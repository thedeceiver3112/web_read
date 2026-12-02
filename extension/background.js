const STORAGE_KEY_POSTS = 'socialFeedPosts';
const STORAGE_KEY_SETTINGS = 'socialFeedSettings';
const MAX_STORED_POSTS = 500;
const COMMENT_CACHE_TTL_MS = 5 * 60 * 1000;
const commentCache = new Map();

const DEFAULT_SETTINGS = {
  enabled: true,
  facebook: true,
  threads: true,
  skipSponsored: true,
  autoScrollWhenBottom: true
};

async function getSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEY_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(data[STORAGE_KEY_SETTINGS] || {}) };
}

async function getStoredPosts() {
  const data = await chrome.storage.local.get(STORAGE_KEY_POSTS);
  return Array.isArray(data[STORAGE_KEY_POSTS]) ? data[STORAGE_KEY_POSTS] : [];
}

function summarizeCounts(posts) {
  let facebook = 0;
  let threads = 0;
  for (const post of posts) {
    if (post.platform === 'facebook') facebook += 1;
    else if (post.platform === 'threads') threads += 1;
  }
  return { total: posts.length, facebook, threads };
}

async function broadcastToReaderTabs(message) {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id || !tab.url) continue;
    if (/^https?:\/\//i.test(tab.url) && !/facebook\.com|threads\.(net|com)/i.test(tab.url)) {
      chrome.tabs.sendMessage(tab.id, message).catch(() => {});
    }
  }
}

function normalizePostRecord(raw) {
  return {
    id: String(raw.id),
    fingerprint: String(raw.fingerprint || ''),
    platform: raw.platform === 'threads' ? 'threads' : 'facebook',
    author: String(raw.author || 'Người dùng').slice(0, 120),
    topic: String(raw.topic || '').slice(0, 120),
    timeText: String(raw.timeText || '').slice(0, 40),
    text: String(raw.text).trim().slice(0, 8000),
    images: Array.isArray(raw.images)
      ? raw.images.filter(img => img && img.url).slice(0, 8).map(img => ({
          url: String(img.url),
          alt: String(img.alt || '').slice(0, 160)
        }))
      : [],
    replyCount: String(raw.replyCount || '').slice(0, 20),
    likeCount: String(raw.likeCount || '').slice(0, 20),
    permalink: String(raw.permalink || ''),
    capturedAt: Number(raw.capturedAt) || Date.now()
  };
}

async function mergeIncomingPosts(incomingPosts) {
  if (!Array.isArray(incomingPosts) || incomingPosts.length === 0) {
    const existing = await getStoredPosts();
    return { added: [], posts: existing, counts: summarizeCounts(existing) };
  }

  const settings = await getSettings();
  const existing = await getStoredPosts();
  const seenIds = new Set(existing.map(p => p.id));
  const seenFingerprints = new Set(existing.map(p => p.fingerprint).filter(Boolean));
  const added = [];

  for (const raw of incomingPosts) {
    if (!raw || !raw.id || !raw.text) continue;
    if (raw.platform === 'facebook' && !settings.facebook) continue;
    if (raw.platform === 'threads' && !settings.threads) continue;
    if (settings.skipSponsored && raw.isSponsored) continue;
    if (seenIds.has(raw.id)) continue;
    if (raw.fingerprint && seenFingerprints.has(raw.fingerprint)) continue;

    seenIds.add(raw.id);
    if (raw.fingerprint) seenFingerprints.add(raw.fingerprint);
    added.push(normalizePostRecord(raw));
  }

  if (added.length > 0) {
    const merged = existing.concat(added).slice(-MAX_STORED_POSTS);
    await chrome.storage.local.set({ [STORAGE_KEY_POSTS]: merged });
    const counts = summarizeCounts(merged);
    await broadcastToReaderTabs({
      type: 'SOCIAL_FEED_UPDATED',
      added,
      posts: merged,
      counts,
      settings
    });
    return { added, posts: merged, counts };
  }

  return { added: [], posts: existing, counts: summarizeCounts(existing) };
}

async function getSocialTabs() {
  return chrome.tabs.query({
    url: ['*://*.facebook.com/*', '*://*.threads.net/*', '*://*.threads.com/*']
  });
}

async function commandSocialTabs(action, targetPlatform = 'all') {
  const settings = await getSettings();
  const tabs = await getSocialTabs();
  const eligible = tabs.filter(tab => {
    const isFb = /facebook\.com/i.test(tab.url || '');
    const isThreads = /threads\.(net|com)/i.test(tab.url || '');
    if (targetPlatform === 'facebook') return isFb;
    if (targetPlatform === 'threads') return isThreads;
    return (isFb && settings.facebook) || (isThreads && settings.threads);
  });

  if (eligible.length === 0) {
    return { ok: false, reason: 'NO_SOCIAL_TAB', tabCount: 0, addedCount: 0 };
  }

  let totalAdded = 0;
  const results = await Promise.all(eligible.map(async tab => {
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: action, settings });
      if (resp && Array.isArray(resp.posts) && resp.posts.length > 0) {
        const res = await mergeIncomingPosts(resp.posts);
        totalAdded += res.added.length;
      }
      return { tabId: tab.id, ok: true };
    } catch (_) {
      return { tabId: tab.id, ok: false };
    }
  }));

  const posts = await getStoredPosts();
  return {
    ok: results.some(r => r.ok),
    tabCount: eligible.length,
    addedCount: totalAdded,
    posts,
    counts: summarizeCounts(posts),
    settings
  };
}

function waitForTabComplete(tabId, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    function onUpdated(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        done();
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then(t => {
      if (t && t.status === 'complete') {
        clearTimeout(timer);
        done();
      }
    }).catch(() => {});
  });
}

async function fetchPostCommentsInBackground(postId, permalink, forceRefresh = false) {
  if (!permalink || !/^https?:\/\/(www\.)?(facebook\.com|threads\.(net|com))/i.test(permalink)) {
    return { ok: false, postId, reason: 'INVALID_PERMALINK', comments: [] };
  }

  const cached = commentCache.get(permalink);
  if (!forceRefresh && cached && (Date.now() - cached.ts < COMMENT_CACHE_TTL_MS)) {
    return { ok: true, postId, permalink, comments: cached.comments, fromCache: true };
  }

  let tempTab = null;
  try {
    tempTab = await chrome.tabs.create({ url: permalink, active: false });
    await waitForTabComplete(tempTab.id, 10000);
    // Allow React/Meta hydration for reply threads
    await new Promise(r => setTimeout(r, 1800));
    const resp = await chrome.tabs.sendMessage(tempTab.id, { type: 'EXTRACT_COMMENTS', permalink });
    const comments = Array.isArray(resp?.comments) ? resp.comments : [];
    commentCache.set(permalink, { ts: Date.now(), comments });
    return { ok: true, postId, permalink, comments };
  } catch (err) {
    return { ok: false, postId, permalink, comments: [], error: String(err?.message || err) };
  } finally {
    if (tempTab && tempTab.id) {
      chrome.tabs.remove(tempTab.id).catch(() => {});
    }
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const data = await chrome.storage.local.get(STORAGE_KEY_SETTINGS);
  if (!data[STORAGE_KEY_SETTINGS]) {
    await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: DEFAULT_SETTINGS });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (!msg || !msg.type) {
      sendResponse({ ok: false });
      return;
    }

    if (msg.type === 'SOCIAL_POSTS_DISCOVERED') {
      const settings = await getSettings();
      if (!settings.enabled) {
        sendResponse({ ok: true, skipped: true });
        return;
      }
      const res = await mergeIncomingPosts(msg.posts || []);
      sendResponse({ ok: true, addedCount: res.added.length, counts: res.counts });
      return;
    }

    if (msg.type === 'GET_STATUS_AND_POSTS') {
      const [posts, settings, tabs] = await Promise.all([
        getStoredPosts(),
        getSettings(),
        getSocialTabs()
      ]);
      sendResponse({
        ok: true,
        posts,
        counts: summarizeCounts(posts),
        settings,
        socialTabs: tabs.map(t => ({
          id: t.id,
          url: t.url,
          title: t.title,
          platform: /facebook\.com/i.test(t.url || '') ? 'facebook' : 'threads'
        }))
      });
      return;
    }

    if (msg.type === 'UPDATE_SETTINGS') {
      const current = await getSettings();
      const next = { ...current, ...(msg.settings || {}) };
      await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: next });
      sendResponse({ ok: true, settings: next });
      return;
    }

    if (msg.type === 'SCAN_SOCIAL_TABS') {
      const res = await commandSocialTabs('SCAN_NOW', msg.platform || 'all');
      sendResponse(res);
      return;
    }

    if (msg.type === 'SCROLL_MORE_SOCIAL_TABS') {
      const res = await commandSocialTabs('SCROLL_MORE', msg.platform || 'all');
      sendResponse(res);
      return;
    }

    if (msg.type === 'FETCH_POST_COMMENTS') {
      const res = await fetchPostCommentsInBackground(msg.postId, msg.permalink, Boolean(msg.forceRefresh));
      sendResponse(res);
      return;
    }

    if (msg.type === 'CLEAR_SOCIAL_FEED') {
      commentCache.clear();
      await chrome.storage.local.set({ [STORAGE_KEY_POSTS]: [] });
      const settings = await getSettings();
      await broadcastToReaderTabs({
        type: 'SOCIAL_FEED_CLEARED',
        posts: [],
        counts: { total: 0, facebook: 0, threads: 0 },
        settings
      });
      sendResponse({ ok: true, counts: { total: 0, facebook: 0, threads: 0 } });
      return;
    }

    if (msg.type === 'OPEN_SOCIAL_TAB') {
      const url = msg.url || (msg.platform === 'threads' ? 'https://www.threads.com/' : 'https://www.facebook.com/');
      await chrome.tabs.create({ url, active: true });
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false });
  })();
  return true;
});
