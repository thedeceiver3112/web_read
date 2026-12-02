async function refreshPopup() {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_STATUS_AND_POSTS' });
  if (!resp || !resp.ok) return;

  document.getElementById('cnt-total').textContent = resp.counts.total || 0;
  document.getElementById('cnt-fb').textContent = resp.counts.facebook || 0;
  document.getElementById('cnt-threads').textContent = resp.counts.threads || 0;

  document.getElementById('opt-enabled').checked = resp.settings.enabled !== false;
  document.getElementById('opt-fb').checked = resp.settings.facebook !== false;
  document.getElementById('opt-threads').checked = resp.settings.threads !== false;
  document.getElementById('opt-skip-ads').checked = resp.settings.skipSponsored !== false;

  const tabs = resp.socialTabs || [];
  const fbCount = tabs.filter(t => t.platform === 'facebook').length;
  const thCount = tabs.filter(t => t.platform === 'threads').length;
  const statusEl = document.getElementById('tab-status');

  if (tabs.length === 0) {
    statusEl.innerHTML = '<span class="pill-warn">Chưa mở tab Facebook hoặc Threads.</span> Hãy mở và đăng nhập như bình thường để đồng bộ.';
  } else {
    statusEl.innerHTML = `<span class="pill-ok">Đang kết nối:</span> ${fbCount} tab Facebook • ${thCount} tab Threads.`;
  }
}

function showMsg(text) {
  const el = document.getElementById('popup-msg');
  el.textContent = text;
  if (text) {
    setTimeout(() => {
      if (el.textContent === text) el.textContent = '';
    }, 3200);
  }
}

async function saveSettings() {
  await chrome.runtime.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: {
      enabled: document.getElementById('opt-enabled').checked,
      facebook: document.getElementById('opt-fb').checked,
      threads: document.getElementById('opt-threads').checked,
      skipSponsored: document.getElementById('opt-skip-ads').checked
    }
  });
  showMsg('Đã lưu cài đặt đồng bộ.');
}

document.addEventListener('DOMContentLoaded', () => {
  refreshPopup();

  ['opt-enabled', 'opt-fb', 'opt-threads', 'opt-skip-ads'].forEach(id => {
    document.getElementById(id).addEventListener('change', saveSettings);
  });

  document.getElementById('btn-scan').addEventListener('click', async () => {
    showMsg('Đang quét bài viết...');
    const res = await chrome.runtime.sendMessage({ type: 'SCAN_SOCIAL_TABS' });
    if (res && res.reason === 'NO_SOCIAL_TAB') {
      showMsg('Chưa có tab Facebook hoặc Threads đang mở!');
    } else {
      showMsg(`Đã thêm ${res?.addedCount || 0} bài mới.`);
      refreshPopup();
    }
  });

  document.getElementById('btn-scroll').addEventListener('click', async () => {
    showMsg('Đang cuộn tab FB/Threads để lấy thêm...');
    const res = await chrome.runtime.sendMessage({ type: 'SCROLL_MORE_SOCIAL_TABS' });
    if (res && res.reason === 'NO_SOCIAL_TAB') {
      showMsg('Hãy mở sẵn tab Facebook hoặc Threads trước.');
    } else {
      showMsg(`Đã kéo thêm ${res?.addedCount || 0} bài mới.`);
      refreshPopup();
    }
  });

  document.getElementById('btn-open-fb').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_SOCIAL_TAB', platform: 'facebook' });
  });

  document.getElementById('btn-open-threads').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_SOCIAL_TAB', platform: 'threads' });
  });

  document.getElementById('btn-clear').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_SOCIAL_FEED' });
    showMsg('Đã xóa bộ nhớ tạm Feed.');
    refreshPopup();
  });
});
