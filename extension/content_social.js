(function () {
  const HOST = location.hostname.toLowerCase();
  const PLATFORM = HOST.includes('facebook.com')
    ? 'facebook'
    : (HOST.includes('threads.net') || HOST.includes('threads.com') ? 'threads' : null);

  if (!PLATFORM) return;

  const sentIds = new Set();
  let scanTimer = null;

  function simpleHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function cleanText(raw) {
    return String(raw || '')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  function isUiNoiseLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return true;
    if (/^(\d+([.,]\d+)?[KkMm]?|·|•|>|\.\.\.)$/.test(trimmed)) return true;
    if (/^(Thích|Bình luận|Chia sẻ|Gửi|Theo dõi|Đang theo dõi|Xem thêm|Thu gọn|Trả lời|Đăng lại|Chính thức|Ghim|Like|Comment|Share|Reply|Repost|Follow|Following|See more|See translation|Xem bản dịch|Dịch|Translate|Sponsored|Được tài trợ|Cuộc trò chuyện đầu tiên|First conversation|Tác giả|Author)$/i.test(trimmed)) {
      return true;
    }
    return false;
  }

  function dedupeLines(lines) {
    const out = [];
    const seen = new Set();
    for (const raw of lines) {
      const line = cleanText(raw);
      if (!line || isUiNoiseLine(line)) continue;
      const norm = line.toLowerCase();
      if (seen.has(norm)) continue;
      if (out.some(existing => existing.toLowerCase().includes(norm))) continue;
      seen.add(norm);
      out.push(line);
    }
    return out;
  }

  function extractImagesFromContainer(container, platform) {
    const imgs = [];
    const seenUrls = new Set();
    const imgEls = Array.from(container.querySelectorAll('img'));

    for (const img of imgEls) {
      if (platform === 'facebook' && img.closest('[role="article"]') !== container) {
        // Ignore nested comment avatars/images when extracting main post images
        if (container.getAttribute('role') === 'article' && img.closest('[role="article"]')?.parentElement?.closest('[role="article"]') === container) {
          continue;
        }
      }
      const src = img.currentSrc || img.src || '';
      if (!src || !/^https?:/i.test(src)) continue;
      if (/emoji|static\.xx\.fbcdn\.net\/images\/emoji|data:image/i.test(src)) continue;

      const alt = cleanText(img.getAttribute('alt') || '');
      if (/^(ảnh đại diện|profile picture|avatar)/i.test(alt) || /ảnh đại diện của/i.test(alt)) continue;
      if (img.closest('a[href^="/@"]:not([href*="/post/"])')) continue;
      if (img.closest('h2, h3, h4')) continue;

      const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
      const w = Math.max(img.naturalWidth || 0, img.width || 0, rect.width || 0);
      const h = Math.max(img.naturalHeight || 0, img.height || 0, rect.height || 0);
      // Skip tiny UI icons & avatars (<= 64px) unless explicitly a photo link
      const isPhotoAnchor = Boolean(img.closest('a[href*="/photo"], a[href*="/post/"]'));
      if (!isPhotoAnchor && ((w > 0 && w < 72) || (h > 0 && h < 72))) continue;
      if (w > 0 && w <= 48 && h > 0 && h <= 48) continue;

      const dedupeKey = src.split('?')[0];
      if (seenUrls.has(dedupeKey)) continue;
      seenUrls.add(dedupeKey);
      imgs.push({ url: src, alt: alt || '' });
    }
    return imgs.slice(0, 8);
  }

  function extractCountNearLabels(container, patterns) {
    const els = Array.from(container.querySelectorAll('svg, [aria-label], [role="button"]'));
    for (const el of els) {
      const titleText = el.tagName?.toLowerCase() === 'svg' ? (el.querySelector('title')?.textContent || '') : '';
      const label = el.getAttribute('aria-label') || titleText || '';
      if (!label || !patterns.some(re => re.test(label))) continue;
      const lm = label.match(/(\d+(?:[.,]\d+)?\s*[KkMm]?)/);
      if (lm) return lm[1].replace(/\s+/g, '');
      const btn = el.closest('[role="button"], button, a') || el.parentElement;
      if (!btn) continue;
      for (const candidate of [btn.innerText, btn.nextElementSibling?.innerText, btn.parentElement?.innerText]) {
        const txt = cleanText(candidate || '');
        const m = txt.match(/(?:^|\s)(\d+(?:[.,]\d+)?\s*[KkMm]?)(?:\s|$)/);
        if (m) return m[1].replace(/\s+/g, '');
      }
    }
    return '';
  }

  function extractFacebookPosts() {
    const candidates = Array.from(
      document.querySelectorAll('[role="feed"] [role="article"], [role="main"] [role="article"]')
    );
    const posts = [];

    for (const article of candidates) {
      if (article.parentElement && article.parentElement.closest('[role="article"]')) continue;

      const sponsoredMarker = article.querySelector(
        'a[aria-label="Được tài trợ"], a[aria-label="Sponsored"], span[aria-label="Được tài trợ"], span[aria-label="Sponsored"]'
      );
      let isSponsored = Boolean(sponsoredMarker);
      if (!isSponsored) {
        const headerText = (article.querySelector('h2, h3, h4')?.parentElement?.innerText || '').slice(0, 180);
        if (/\b(Được tài trợ|Sponsored)\b/i.test(headerText)) {
          isSponsored = true;
        }
      }

      let author = '';
      let topic = '';
      const headingEl = article.querySelector('h2, h3, h4');
      if (headingEl) {
        const rawHead = cleanText(headingEl.innerText)
          .replace(/\s*·\s*(Theo dõi|Follow|Tham gia|Join).*$/i, '')
          .replace(/\s*\n.*/g, '')
          .trim();
        const splitGroup = rawHead.split(/\s*[▸▶>]\s*/);
        if (splitGroup.length >= 2) {
          author = splitGroup[0].trim();
          topic = splitGroup.slice(1).join(' > ').trim();
        } else {
          author = rawHead;
        }
      }
      if (!author) {
        const strongLink = article.querySelector('a[role="link"] strong, strong a[role="link"]');
        if (strongLink) author = cleanText(strongLink.innerText);
      }

      let permalink = '';
      let timeText = '';
      const linkEls = Array.from(
        article.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"], a[href*="story_fbid"], a[href*="/videos/"], a[href*="/reel/"], a[href*="/photos/"], a[href*="pfbid"]')
      );
      for (const a of linkEls) {
        if (a.closest('[role="article"]') !== article) continue;
        if (!permalink) {
          try {
            const u = new URL(a.href, location.origin);
            permalink = `${u.origin}${u.pathname}${u.search && u.href.includes('story_fbid') ? u.search : ''}`;
          } catch (_) {
            permalink = a.href || '';
          }
        }
        const t = cleanText(a.innerText);
        if (!timeText && t && t.length <= 30 && !/thích|bình luận|chia sẻ|like|comment|share/i.test(t)) {
          timeText = t;
        }
      }

      const messageEls = Array.from(
        article.querySelectorAll('[data-ad-preview="message"], [data-ad-comet-preview="message"]')
      ).filter(el => el.closest('[role="article"]') === article);

      let textBlocks = [];
      if (messageEls.length > 0) {
        textBlocks = messageEls.map(el => cleanText(el.innerText));
      } else {
        const dirAutos = Array.from(article.querySelectorAll('[dir="auto"]')).filter(el => {
          if (el.closest('[role="article"]') !== article) return false;
          if (el.closest('h2, h3, h4, [role="button"], form')) return false;
          if (el.querySelector('[dir="auto"]')) return false;
          return true;
        });
        textBlocks = dirAutos.map(el => cleanText(el.innerText));
      }

      const cleanedBlocks = dedupeLines(textBlocks).filter(block => {
        if (author && block === author) return false;
        if (topic && block === topic) return false;
        if (timeText && block === timeText) return false;
        return block.length >= 4;
      });

      const images = extractImagesFromContainer(article, 'facebook');
      const bodyText = cleanedBlocks.join('\n').trim() || (images.length > 0 ? '[Bài đăng hình ảnh]' : '');
      if (!bodyText) continue;

      const replyCount = extractCountNearLabels(article, [/bình luận/i, /comment/i]);
      const likeCount = extractCountNearLabels(article, [/^thích$/i, /^like$/i, /cảm xúc/i, /reaction/i]);

      const fingerprint = `${PLATFORM}:${simpleHash(`${author}|${bodyText.slice(0, 160)}`)}`;
      const idMatch = permalink.match(/(pfbid[A-Za-z0-9]+|posts\/[^/?]+|permalink\/[^/?]+|videos\/\d+|reel\/\d+)/);
      const id = idMatch ? `fb_${simpleHash(idMatch[1])}` : `fb_${simpleHash(`${author}|${bodyText.slice(0, 160)}`)}`;

      posts.push({
        id,
        fingerprint,
        platform: 'facebook',
        author: author || 'Facebook User',
        topic,
        timeText,
        text: bodyText,
        images,
        replyCount,
        likeCount,
        permalink,
        isSponsored,
        capturedAt: Date.now()
      });
    }

    return posts;
  }

  function extractSingleThreadsCard(card) {
    const timeEl = card.querySelector('time');
    const postLinkEl = card.querySelector('a[href*="/post/"]');
    if (!timeEl && !postLinkEl) return null;

    let author = '';
    const authorLink = Array.from(card.querySelectorAll('a[href^="/@"]')).find(a => !a.href.includes('/post/'));
    if (authorLink) {
      const hrefMatch = authorLink.getAttribute('href')?.match(/^\/(@[^/?]+)/);
      author = cleanText(authorLink.innerText) || (hrefMatch ? hrefMatch[1] : '');
    }

    // Topic tag (e.g. "zzziiz.00 > Microsoft Office specialist" or "Thịnh hành: Chợ Hàng")
    let topic = '';
    const topicLink = Array.from(card.querySelectorAll('a[href*="serp_type=tags"], a[href*="/search?"]')).find(a => {
      const txt = cleanText(a.innerText);
      return txt && txt !== author;
    });
    if (topicLink) {
      topic = cleanText(topicLink.innerText);
    } else {
      const trendEl = Array.from(card.querySelectorAll('[dir="auto"], span')).find(el =>
        /^(Thịnh hành|Trending)\s*:/i.test(cleanText(el.innerText))
      );
      if (trendEl) topic = cleanText(trendEl.innerText);
    }

    const timeText = timeEl ? cleanText(timeEl.innerText) : '';
    let permalink = '';
    if (postLinkEl) {
      try {
        const u = new URL(postLinkEl.href, location.origin);
        permalink = `${u.origin}${u.pathname}`;
      } catch (_) {
        permalink = postLinkEl.href || '';
      }
    }

    const dirAutos = Array.from(card.querySelectorAll('[dir="auto"]')).filter(el => {
      if (el.closest('time, button, [role="button"]')) return false;
      if (el.querySelector('[dir="auto"]')) return false;
      return true;
    });

    const cleanedBlocks = dedupeLines(dirAutos.map(el => el.innerText)).filter(block => {
      if (author && (block === author || `@${block}` === author || block === author.replace(/^@/, ''))) return false;
      if (topic && block === topic) return false;
      if (timeText && block === timeText) return false;
      if (/^Còn \d+ (giờ|phút)/i.test(block)) return false;
      return block.length >= 2;
    });

    const images = extractImagesFromContainer(card, 'threads');
    const bodyText = cleanedBlocks.join('\n').trim() || (images.length > 0 ? '[Bài đăng hình ảnh]' : '');
    if (!bodyText) return null;

    const replyCount = extractCountNearLabels(card, [/trả lời/i, /bình luận/i, /reply/i, /comment/i]);
    const likeCount = extractCountNearLabels(card, [/^thích$/i, /^like$/i]);

    const fingerprint = `threads:${simpleHash(`${author}|${bodyText.slice(0, 160)}`)}`;
    const postIdMatch = permalink.match(/\/post\/([^/?]+)/);
    const id = postIdMatch ? `th_${postIdMatch[1]}` : `th_${simpleHash(`${author}|${bodyText.slice(0, 160)}`)}`;

    return {
      id,
      fingerprint,
      platform: 'threads',
      author: author || '@threads_user',
      topic,
      timeText,
      text: bodyText,
      images,
      replyCount,
      likeCount,
      permalink,
      isSponsored: false,
      capturedAt: Date.now()
    };
  }

  function extractThreadsPosts() {
    const containers = Array.from(
      document.querySelectorAll('div[data-pressable-container="true"], article')
    );
    const posts = [];
    const seenContainers = new Set();

    for (const card of containers) {
      const parentCard = card.parentElement?.closest('div[data-pressable-container="true"], article');
      if (parentCard && seenContainers.has(parentCard)) continue;
      const item = extractSingleThreadsCard(card);
      if (!item) continue;
      seenContainers.add(card);
      posts.push(item);
    }

    return posts;
  }

  function extractPostComments() {
    if (PLATFORM === 'threads') {
      const currentPath = location.pathname.replace(/\/$/, '');
      const items = extractThreadsPosts();
      const comments = [];
      let foundRoot = false;

      for (const item of items) {
        const itemPath = item.permalink ? (() => {
          try { return new URL(item.permalink).pathname.replace(/\/$/, ''); } catch (_) { return ''; }
        })() : '';
        if (!foundRoot && ((itemPath && currentPath && itemPath === currentPath) || item === items[0])) {
          foundRoot = true;
          continue;
        }
        comments.push(item);
        if (comments.length >= 45) break;
      }
      return comments;
    }

    // Facebook detail comments extraction
    const comments = [];
    const seenIds = new Set();
    const candidates = Array.from(document.querySelectorAll('[role="article"]'));

    for (const el of candidates) {
      const isNested = Boolean(el.parentElement && el.parentElement.closest('[role="article"]'));
      const aria = el.getAttribute('aria-label') || '';
      const isCommentAria = /comment|bình luận|phản hồi|reply/i.test(aria);
      if (!isNested && !isCommentAria) continue;

      let author = '';
      const authorEl = el.querySelector('a[role="link"] span, strong, h3, h4');
      if (authorEl) author = cleanText(authorEl.innerText);

      let timeText = '';
      const timeLink = el.querySelector('a[href*="comment_id"], a[href*="reply_comment_id"]');
      if (timeLink) timeText = cleanText(timeLink.innerText);

      const dirAutos = Array.from(el.querySelectorAll('[dir="auto"]')).filter(n => {
        if (n.closest('[role="button"], form')) return false;
        if (n.querySelector('[dir="auto"]')) return false;
        return true;
      });
      const lines = dedupeLines(dirAutos.map(n => n.innerText)).filter(line => {
        if (author && line === author) return false;
        if (timeText && line === timeText) return false;
        return line.length >= 2;
      });
      const text = lines.join('\n').trim();
      const images = extractImagesFromContainer(el, 'facebook');
      if (!text && images.length === 0) continue;

      const id = `fbc_${simpleHash(`${author}|${text.slice(0, 120)}`)}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      comments.push({
        id,
        platform: 'facebook',
        author: author || 'Người dùng',
        timeText,
        text: text || '[Hình ảnh bình luận]',
        images
      });
      if (comments.length >= 45) break;
    }

    return comments;
  }

  function extractCurrentPosts() {
    return PLATFORM === 'facebook' ? extractFacebookPosts() : extractThreadsPosts();
  }

  function pushPosts(forceAll = false) {
    const allPosts = extractCurrentPosts();
    const toSend = forceAll
      ? allPosts
      : allPosts.filter(p => !sentIds.has(p.id));

    allPosts.forEach(p => sentIds.add(p.id));
    if (toSend.length > 0) {
      chrome.runtime.sendMessage({ type: 'SOCIAL_POSTS_DISCOVERED', posts: toSend }).catch(() => {});
    }
    return allPosts;
  }

  function scheduleScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      pushPosts(false);
    }, 800);
  }

  const observer = new MutationObserver(() => {
    scheduleScan();
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
  window.addEventListener('scroll', scheduleScan, { passive: true });
  setTimeout(() => pushPosts(true), 1200);

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'SCAN_NOW') {
      const posts = pushPosts(true);
      sendResponse({ ok: true, posts });
      return true;
    }

    if (msg.type === 'SCROLL_MORE') {
      window.scrollBy({
        top: Math.max(700, Math.round(window.innerHeight * 1.45)),
        behavior: 'smooth'
      });
      setTimeout(() => {
        const posts = pushPosts(true);
        sendResponse({ ok: true, posts });
      }, 1450);
      return true;
    }

    if (msg.type === 'EXTRACT_COMMENTS') {
      window.scrollBy({ top: 550, behavior: 'auto' });
      setTimeout(() => {
        const comments = extractPostComments();
        sendResponse({ ok: true, comments });
      }, 950);
      return true;
    }
  });
})();
