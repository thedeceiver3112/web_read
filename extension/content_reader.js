(function () {
  function isWebReadApp() {
    if (document.documentElement.dataset.webReadApp === 'the-deceiver') return true;
    if (document.body && /\btheme-/.test(document.body.className)) return true;
    return Boolean(
      document.getElementById('landing-portal') ||
      document.getElementById('portal-theme-list') ||
      document.getElementById('excel-table') ||
      document.getElementById('workflow-story-stream') ||
      document.getElementById('reader-container') ||
      document.querySelector('[data-stealth-key]')
    );
  }

  if (!isWebReadApp()) return;

  document.documentElement.dataset.socialExtensionReady = '1';

  function postToPage(payload) {
    window.postMessage(payload, '*');
  }

  function announceReady() {
    chrome.runtime.sendMessage({ type: 'GET_STATUS_AND_POSTS' })
      .then(resp => {
        if (!resp || !resp.ok) return;
        postToPage({
          type: 'WEB_READ_EXTENSION_READY',
          version: '1.1.0',
          counts: resp.counts,
          settings: resp.settings,
          socialTabs: resp.socialTabs || []
        });
      })
      .catch(() => {});
  }

  announceReady();

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'SOCIAL_FEED_UPDATED') {
      postToPage({
        type: 'WEB_READ_SOCIAL_FEED_DATA',
        appendOnly: true,
        added: msg.added || [],
        posts: msg.posts || [],
        counts: msg.counts || { total: 0, facebook: 0, threads: 0 },
        settings: msg.settings
      });
    } else if (msg.type === 'SOCIAL_FEED_CLEARED') {
      postToPage({
        type: 'WEB_READ_SOCIAL_FEED_CLEARED',
        counts: msg.counts || { total: 0, facebook: 0, threads: 0 }
      });
    }
  });

  window.addEventListener('message', async (event) => {
    if (event.source !== window || !event.data || !event.data.type) return;
    const { type } = event.data;

    if (type === 'WEB_READ_PING') {
      announceReady();
      return;
    }

    if (type === 'WEB_READ_REQUEST_SOCIAL_FEED') {
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'GET_STATUS_AND_POSTS' });
        if (resp && resp.ok) {
          postToPage({
            type: 'WEB_READ_SOCIAL_FEED_DATA',
            appendOnly: false,
            posts: resp.posts || [],
            counts: resp.counts || { total: 0, facebook: 0, threads: 0 },
            settings: resp.settings,
            socialTabs: resp.socialTabs || []
          });
        }
      } catch (_) {}
      return;
    }

    if (type === 'WEB_READ_SOCIAL_SCAN_NOW') {
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'SCAN_SOCIAL_TABS',
          platform: event.data.platform || 'all'
        });
        postToPage({
          type: 'WEB_READ_SOCIAL_SCAN_RESULT',
          ...(resp || { ok: false })
        });
      } catch (_) {}
      return;
    }

    if (type === 'WEB_READ_SOCIAL_SCROLL_MORE') {
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'SCROLL_MORE_SOCIAL_TABS',
          platform: event.data.platform || 'all'
        });
        postToPage({
          type: 'WEB_READ_SOCIAL_SCROLL_RESULT',
          ...(resp || { ok: false })
        });
      } catch (_) {}
      return;
    }

    if (type === 'WEB_READ_FETCH_COMMENTS') {
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'FETCH_POST_COMMENTS',
          postId: event.data.postId,
          permalink: event.data.permalink,
          forceRefresh: Boolean(event.data.forceRefresh)
        });
        postToPage({
          type: 'WEB_READ_COMMENTS_RESULT',
          ...(resp || { ok: false, postId: event.data.postId, comments: [] })
        });
      } catch (_) {
        postToPage({
          type: 'WEB_READ_COMMENTS_RESULT',
          ok: false,
          postId: event.data.postId,
          permalink: event.data.permalink,
          comments: []
        });
      }
      return;
    }

    if (type === 'WEB_READ_SOCIAL_CLEAR') {
      try {
        await chrome.runtime.sendMessage({ type: 'CLEAR_SOCIAL_FEED' });
      } catch (_) {}
      return;
    }

    if (type === 'WEB_READ_OPEN_SOCIAL_TAB') {
      try {
        await chrome.runtime.sendMessage({
          type: 'OPEN_SOCIAL_TAB',
          platform: event.data.platform || 'facebook',
          url: event.data.url || ''
        });
      } catch (_) {}
    }
  });
})();
