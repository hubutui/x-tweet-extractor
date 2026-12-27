/**
 * X (Twitter) Tweet Extractor - Content Script
 * 提取当前页面用户的推文数据
 * 支持 X 新旧两版 Web 界面:
 * - legacy: 旧版 (data-testid 标记, <time> 元素)
 * - x-web:  新版 (2026-11 起推送, 无 data-testid, 无 <time>)
 */

(function() {
  'use strict';

  if (window.__xTweetExtractorInjected) return;
  window.__xTweetExtractorInjected = true;

  let isExtracting = false;
  let stopRequested = false;
  let extractedTweets = [];
  let extractionProgress = { current: 0, target: 0, scrollCount: 0 };
  let extractionStats = {
    userName: '',
    userHandle: '',
    totalExtracted: 0,
    uiMode: isXWebApp() ? 'x-web' : 'legacy'
  };

  // ---- 界面检测 ----
  // 新版 x-web 只在 <html> 上标记 data-app-version (服务端渲染, document_start 即可读)
  function isXWebApp() {
    return document.documentElement.hasAttribute('data-app-version');
  }

  function getUIMode() {
    return isXWebApp() ? 'x-web' : 'legacy';
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // ---- 推文 ID → 创建时间 ----
  // X 的 status ID 是雪花 ID: 高 42 位 = (创建毫秒 - X epoch), 低 22 位是序号
  // 2010-11 之后的 ID 都带时间戳; 更早的是纯计数器
  const X_EPOCH_MS = 1288834974657; // 2010-11-04 T01:42:54Z
  const FIRST_TIMED_POST_ID = 29700859247n;

  function tweetIdToTimestamp(idStr) {
    try {
      const id = BigInt(idStr);
      if (id < FIRST_TIMED_POST_ID) return '';
      const ms = Number(id >> 22n) + X_EPOCH_MS;
      const d = new Date(ms);
      return isNaN(d.getTime()) ? '' : d.toISOString();
    } catch (e) {
      return '';
    }
  }

  // ---- 用户信息 ----
  function getUserInfo() {
    let userName = '';
    let userHandle = '';

    // X 标题格式: "Name (@handle) / X" (新旧版通用)
    const titleMatch = document.title.match(/^(.+?)\s*\(@(\w+)\)/);
    if (titleMatch) {
      userName = titleMatch[1].trim();
      userHandle = titleMatch[2];
    }

    // 从路径取 handle (两版通用, 最可靠)
    if (!userHandle) {
      const pathMatch = window.location.pathname.match(/^\/(\w+)(?:\/|$)/);
      const reserved = ['home', 'explore', 'notifications', 'messages', 'settings', 'i',
        'compose', 'search', 'login', 'logout', 'signup', 'tos', 'privacy', 'jobs',
        'premium', 'account', 'hashtag', 'intent', 'share', 'download', 'bookmarks',
        'lists', 'communities', 'grok', 'about', 'topics'];
      if (pathMatch && !reserved.includes(pathMatch[1].toLowerCase())) {
        userHandle = pathMatch[1];
      }
    }

    if (isXWebApp()) {
      // 新版: profile header 的 h1 是显示名; @handle 在 header 区的 span 里
      if (!userName) {
        const h1 = document.querySelector('h1');
        if (h1) userName = h1.textContent.trim();
      }
      if (!userHandle) {
        // 新版 profile header 中 @handle 的 span
        const handleEl = Array.from(document.querySelectorAll('span')).find(
          el => el.textContent.trim().startsWith('@') && el.textContent.trim().length <= 16
        );
        if (handleEl) userHandle = handleEl.textContent.trim().slice(1);
      }
    } else {
      // 旧版选择器
      if (!userHandle) {
        const handleEl = document.querySelector('a[href^="/"][role="link"] div[dir="ltr"] span');
        if (handleEl) {
          const text = handleEl.textContent.trim();
          if (text.startsWith('@')) userHandle = text.slice(1);
        }
      }
      if (!userName) {
        const nameEl = document.querySelector('div[data-testid="UserName"] div[dir="auto"] > span, h2[role="heading"] div[dir="auto"] > span, [data-testid="cellInnerDiv"] h2 + div span');
        if (nameEl) userName = nameEl.textContent.trim();
      }
    }

    return { userName: userName || userHandle, userHandle };
  }

  // ---- x-web 辅助 ----
  // 嵌套引用推文的 frame (article 内嵌的 article)
  const XWEB_QUOTE_FRAME = '[data-slot="embedded-tweet-frame"]';

  function xwebInQuote(article, el) {
    const frame = el.closest(XWEB_QUOTE_FRAME);
    return !!frame && article.contains(frame);
  }

  // 指向 /<user>/status/<id> 的链接 (排除 /photo/N, /analytics 等)
  const STATUS_PATH_RE = /^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)\/?$/;

  function xwebStatusLinks(scope, ownOnly) {
    return Array.from(scope.querySelectorAll('a[href*="/status/"]')).filter(a => {
      if (ownOnly && xwebInQuote(scope, a)) return false;
      try {
        return STATUS_PATH_RE.test(new URL(a.href, location.href).pathname);
      } catch (e) {
        return false;
      }
    });
  }

  function xwebOwnPermalink(article) {
    // 时间线帖子: 外层包裹 div[role=link][data-href="/<user>/status/<id>"]
    const wrapper = article.parentElement?.closest('[role="link"][data-href]');
    const href = wrapper?.getAttribute('data-href');
    if (href) {
      const m = href.match(STATUS_PATH_RE);
      if (m) return { id: m[1], url: 'https://x.com' + href, path: href };
    }
    // permalink 页面的主贴没有 wrapper; 用 article 内的 status 链接
    const link = xwebStatusLinks(article, true)[0];
    if (link) {
      try {
        const path = new URL(link.href, location.origin).pathname;
        const m = path.match(STATUS_PATH_RE);
        if (m) return { id: m[1], url: 'https://x.com' + path, path };
      } catch (e) { /* fall through */ }
    }
    return null;
  }

  // ---- 推文解析 ----
  function parseTweetElement(article) {
    try {
      if (isXWebApp()) {
        return parseTweetXWeb(article);
      }
      return parseTweetLegacy(article);
    } catch (e) {
      console.error('[X Extractor] 解析推文出错:', e);
      return null;
    }
  }

  function parseTweetLegacy(article) {
    const tweetData = {
      id: '',
      text: '',
      createdAt: '',
      timestamp: '',
      likes: 0,
      retweets: 0,
      replies: 0,
      views: 0,
      isRetweet: false,
      hasMedia: false,
      url: ''
    };

    const textEl = article.querySelector('[data-testid="tweetText"]');
    if (textEl) {
      tweetData.text = textEl.textContent.trim();
    }

    const timeEl = article.querySelector('time');
    if (timeEl) {
      tweetData.timestamp = timeEl.getAttribute('datetime') || '';
      tweetData.createdAt = timeEl.textContent.trim();

      const linkEl = timeEl.closest('a[href*="/status/"]');
      if (linkEl) {
        const href = linkEl.getAttribute('href');
        if (href) {
          tweetData.url = 'https://x.com' + href;
          const idMatch = href.match(/\/status\/(\d+)/);
          if (idMatch) tweetData.id = idMatch[1];
        }
      }
    }

    const metrics = article.querySelectorAll('[data-testid$="-count"]');
    metrics.forEach(el => {
      const testId = el.getAttribute('data-testid') || '';
      const value = parseMetric(el.textContent);
      if (testId.includes('reply')) tweetData.replies = value;
      else if (testId.includes('retweet')) tweetData.retweets = value;
      else if (testId.includes('like')) tweetData.likes = value;
    });

    const retweetBadge = article.querySelector('[data-testid="socialContext"]');
    if (retweetBadge) {
      const ctxText = retweetBadge.textContent;
      tweetData.isRetweet = ctxText.includes('转发') || ctxText.includes('Retweeted') || ctxText.includes('reposted');
    }

    const mediaEls = article.querySelectorAll('[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="card.layoutLarge.media"]');
    tweetData.hasMedia = mediaEls.length > 0;

    // 旧版兜底: 没有 <time> 时从任意 status 链接取 id/url
    if (!tweetData.id) {
      const anyLink = article.querySelector('a[href*="/status/"]');
      if (anyLink) {
        const href = anyLink.getAttribute('href');
        const idMatch = href && href.match(/\/status\/(\d+)/);
        if (idMatch) {
          tweetData.id = idMatch[1];
          tweetData.url = 'https://x.com' + href;
          tweetData.timestamp = tweetIdToTimestamp(tweetData.id);
        }
      }
    }

    if (!tweetData.text && !tweetData.id) return null;

    return tweetData;
  }

  function parseTweetXWeb(article) {
    const tweetData = {
      id: '',
      text: '',
      createdAt: '',
      timestamp: '',
      likes: 0,
      retweets: 0,
      replies: 0,
      views: 0,
      isRetweet: false,
      hasMedia: false,
      url: ''
    };

    // 正文: article 内非引用区、非 header 的 div[dir="auto"]
    // header 区域的 div[dir="auto"] 在 [data-anchor-to-hovered-child] 内
    // 推文正文带 lang 属性 (翻译版无 lang, 但原文有)
    const textEls = Array.from(article.querySelectorAll('div[dir="auto"]'));
    const mainTextEl = textEls.find(el => {
      if (xwebInQuote(article, el)) return false;
      // 排除 header 区域 (作者名在 data-anchor-to-hovered-child 内)
      if (el.closest('[data-anchor-to-hovered-child]')) return false;
      return true;
    });
    if (mainTextEl) {
      // 排除嵌套引用框的文本: 克隆节点, 移除引用框, 再取 textContent
      const clone = mainTextEl.cloneNode(true);
      clone.querySelectorAll(XWEB_QUOTE_FRAME).forEach(el => el.remove());
      tweetData.text = clone.textContent.replace(/\s+/g, ' ').trim();
    }

    // permalink + id: 从 wrapper 的 data-href 或 status 链接
    const permalink = xwebOwnPermalink(article);
    if (permalink) {
      tweetData.id = permalink.id;
      tweetData.url = permalink.url;
      // 新版无 <time> 元素, 时间戳从雪花 ID 反推
      tweetData.timestamp = tweetIdToTimestamp(permalink.id);
      tweetData.createdAt = tweetData.timestamp ? tweetData.timestamp.split('T')[0] : '';
    }

    // 互动数: [data-engagement-action="reply|retweet|like|bookmark"], 浏览量为 generic
    const engageEls = article.querySelectorAll('[data-engagement-action]');
    engageEls.forEach(el => {
      const action = el.getAttribute('data-engagement-action') || '';
      // 计数可能包在内层 span 里 (动画数字), 取最深层文本
      const countEl = el.querySelector('span') || el;
      const value = parseMetric(countEl.textContent);
      if (action === 'reply') tweetData.replies = value;
      else if (action === 'retweet') tweetData.retweets = value;
      else if (action === 'like') tweetData.likes = value;
      else if (action === 'bookmark') tweetData.views = 0; // bookmark 无数值
    });

    // 浏览量: 新版用 generic action 或 analytics 链接
    const viewEl = article.querySelector('[data-engagement-action="generic"], a[href*="/analytics"]');
    if (viewEl) {
      const countEl = viewEl.querySelector('span') || viewEl;
      const v = parseMetric(countEl.textContent);
      if (v > 0) tweetData.views = v;
    }

    // 转发检测: socialContext 样式的 header (新版可能是普通 div, 检查文本)
    // 新版中转发的 header 链接指向转发者主页 (非 /i/ 路径)
    const repostLink = Array.from(article.querySelectorAll('a[href^="/"]')).find(a => {
      const href = a.getAttribute('href') || '';
      if (href.startsWith('/i/') || href.includes('/status/')) return false;
      const header = a.closest('div');
      if (!header) return false;
      const text = header.textContent || '';
      return /retweeted|reposted|转发/i.test(text);
    });
    if (repostLink) tweetData.isRetweet = true;

    // 媒体: 新版用 data-press-control / photo 链接 / 视频缩略图
    const mediaEls = article.querySelectorAll(
      '[data-press-control], a[href*="/photo/"], img[alt="Video thumbnail"], video'
    );
    // 排除头像等小图: 只检查图片类媒体
    tweetData.hasMedia = Array.from(mediaEls).some(el => {
      if (el.tagName === 'IMG') {
        const src = el.src || '';
        return src.includes('pbs.twimg.com/media') || src.includes('ext_tw_video_thumb') || src.includes('amplify_video_thumb');
      }
      return true;
    });

    if (!tweetData.text && !tweetData.id) return null;

    return tweetData;
  }

  function parseMetric(text) {
    if (!text) return 0;
    const clean = text.trim().replace(/,/g, '');
    if (clean.endsWith('K') || clean.endsWith('k')) return Math.round(parseFloat(clean) * 1000);
    if (clean.endsWith('M') || clean.endsWith('m')) return Math.round(parseFloat(clean) * 1000000);
    if (clean.endsWith('万')) return Math.round(parseFloat(clean) * 10000);
    return parseInt(clean) || 0;
  }

  function isTweetInDateRange(tweet, startDate, endDate) {
    const tweetDate = tweet.timestamp ? new Date(tweet.timestamp) : null;
    if (!tweetDate || isNaN(tweetDate.getTime())) {
      return true;
    }

    if (startDate) {
      const cutoffStart = new Date(startDate);
      cutoffStart.setHours(0, 0, 0, 0);
      if (tweetDate < cutoffStart) {
        return false;
      }
    }

    if (endDate) {
      const cutoffEnd = new Date(endDate);
      cutoffEnd.setHours(23, 59, 59, 999);
      if (tweetDate > cutoffEnd) {
        return false;
      }
    }

    return true;
  }

  function isTweetBeforeStartDate(tweet, startDate) {
    if (!startDate) return false;

    const tweetDate = tweet.timestamp ? new Date(tweet.timestamp) : null;
    if (tweetDate && !isNaN(tweetDate.getTime())) {
      const cutoffDate = new Date(startDate);
      cutoffDate.setHours(0, 0, 0, 0);
      return tweetDate < cutoffDate;
    }

    return false;
  }

  // ---- 获取时间线上的推文 article 元素 ----
  function getTimelineArticles() {
    if (isXWebApp()) {
      // 新版: 时间线是 ul > li > article; 排除嵌套的引用推文 article
      // permalink 页面的主贴不在 li 里, 也要包含
      const articles = Array.from(document.querySelectorAll('article'));
      return articles.filter(a => {
        // 排除引用框内的嵌套 article
        if (a.closest(XWEB_QUOTE_FRAME)) return false;
        return true;
      });
    }
    // 旧版
    return Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
  }

  async function extractTweets(options = {}) {
    const maxTweets = options.maxTweets || 5000;
    const maxScrolls = options.maxScrolls || 500;
    const scrollDelay = options.scrollDelay || 1000;
    const startDate = options.startDate || null;
    const endDate = options.endDate || null;

    if (isExtracting) {
      return { success: false, error: '正在提取中，请稍候...' };
    }

    isExtracting = true;
    stopRequested = false;
    extractedTweets = [];
    extractionProgress = { current: 0, target: maxTweets, scrollCount: 0 };
    const seenIds = new Set();
    let reachedDateLimit = false;

    const uiMode = getUIMode();
    extractionStats.uiMode = uiMode;

    const userInfo = getUserInfo();
    extractionStats.userName = userInfo.userName;
    extractionStats.userHandle = userInfo.userHandle;

    notifyPopup({ type: 'extraction-started', stats: extractionStats });

    let scrollCount = 0;
    let noNewCount = 0;

    try {
      while (isExtracting && !stopRequested && scrollCount < maxScrolls && extractedTweets.length < maxTweets && noNewCount < 5 && !reachedDateLimit) {
        const articles = getTimelineArticles();
        let newFound = 0;

        articles.forEach(article => {
          const tweet = parseTweetElement(article);
          if (tweet && tweet.id && !seenIds.has(tweet.id)) {
            if (isTweetInDateRange(tweet, startDate, endDate)) {
              seenIds.add(tweet.id);
              extractedTweets.push(tweet);
              newFound++;
            }
          }
        });

        if (startDate && articles.length > 0) {
          const oldestArticle = articles[articles.length - 1];
          const oldestTweet = parseTweetElement(oldestArticle);
          if (oldestTweet && isTweetBeforeStartDate(oldestTweet, startDate)) {
            let allOlder = true;
            for (let i = Math.max(0, articles.length - 3); i < articles.length; i++) {
              const t = parseTweetElement(articles[i]);
              if (t && !isTweetBeforeStartDate(t, startDate)) {
                allOlder = false;
                break;
              }
            }
            if (allOlder) {
              reachedDateLimit = true;
            }
          }
        }

        extractionStats.totalExtracted = extractedTweets.length;
        extractionProgress.current = extractedTweets.length;
        extractionProgress.scrollCount = scrollCount;

        notifyPopup({
          type: 'extraction-progress',
          stats: extractionStats,
          progress: { ...extractionProgress }
        });

        const scrollContainer = document.scrollingElement || document.documentElement;
        const beforeScrollTop = scrollContainer.scrollTop;
        const beforeHeight = scrollContainer.scrollHeight;

        scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior: 'smooth' });

        await sleep(scrollDelay);

        const afterHeight = scrollContainer.scrollHeight;
        const afterScrollTop = scrollContainer.scrollTop;

        if (newFound === 0 && afterHeight <= beforeHeight && afterScrollTop <= beforeScrollTop) {
          noNewCount++;
        } else {
          noNewCount = 0;
        }

        scrollCount++;
      }

      const result = {
        success: true,
        stopped: stopRequested,
        reachedDateLimit: reachedDateLimit,
        stats: extractionStats,
        tweets: extractedTweets,
        summary: {
          total: extractedTweets.length,
          withMedia: extractedTweets.filter(t => t.hasMedia).length,
          retweets: extractedTweets.filter(t => t.isRetweet).length
        }
      };

      notifyPopup({ type: 'extraction-complete', ...result });
      return result;

    } catch (error) {
      const errResult = { success: false, error: error.message };
      notifyPopup({ type: 'extraction-error', ...errResult });
      return errResult;
    } finally {
      isExtracting = false;
    }
  }

  function stopExtraction() {
    stopRequested = true;
    isExtracting = false;
  }

  function getExtractedData() {
    return {
      stats: extractionStats,
      tweets: extractedTweets,
      summary: {
        total: extractedTweets.length,
        withMedia: extractedTweets.filter(t => t.hasMedia).length,
        retweets: extractedTweets.filter(t => t.isRetweet).length
      }
    };
  }

  function clearData() {
    extractedTweets = [];
    extractionStats = { userName: '', userHandle: '', totalExtracted: 0, uiMode: getUIMode() };
    return { success: true };
  }

  function notifyPopup(message) {
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch (e) {}
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    switch (request.action) {
      case 'extract':
        extractTweets(request.options).catch(e => {
          notifyPopup({ type: 'extraction-error', success: false, error: e.message });
          isExtracting = false;
        });
        sendResponse({ success: true, started: true });
        return false;

      case 'stop':
        stopExtraction();
        sendResponse({ success: true });
        return false;

      case 'getStatus':
        sendResponse({
          isExtracting,
          stopRequested,
          stats: extractionStats,
          progress: extractionProgress,
          hasData: extractedTweets.length > 0
        });
        return false;

      case 'getData':
        sendResponse(getExtractedData());
        return false;

      case 'clear':
        sendResponse(clearData());
        return false;

      case 'ping':
        sendResponse({ pong: true, url: window.location.href, hasData: extractedTweets.length > 0, isExtracting, uiMode: getUIMode() });
        return false;

      default:
        sendResponse({ error: '未知操作' });
        return false;
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      const info = getUserInfo();
      if (info.userHandle) {
        extractionStats.userName = info.userName;
        extractionStats.userHandle = info.userHandle;
      }
    });
  } else {
    const info = getUserInfo();
    if (info.userHandle) {
      extractionStats.userName = info.userName;
      extractionStats.userHandle = info.userHandle;
    }
  }

  console.log('[X Tweet Extractor] 内容脚本已加载, UI模式:', getUIMode());
})();