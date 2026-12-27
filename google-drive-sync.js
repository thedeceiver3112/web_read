/*
 * Optional personal Google Drive sync (scope: drive.file)
 * Files are uploaded straight from the browser to the user's own Google Drive.
 * Story contents never touch The Deceiver servers.
 */
(function () {
  'use strict';

  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const DRIVE_FOLDER_NAME = 'The Deceiver Library';
  const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
  const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
  const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
  const MULTIPART_MAX_BYTES = 4 * 1024 * 1024;
  const TOKEN_SESSION_KEY = 'td_gdrive_token_v1';
  const AUTO_SYNC_KEY = 'td_gdrive_auto_sync_v1';
  const FOLDER_ID_KEY = 'td_gdrive_folder_id_v1';

  const MIME_BY_EXT = {
    pdf: 'application/pdf',
    txt: 'text/plain;charset=utf-8',
    epub: 'application/epub+zip',
    html: 'text/html;charset=utf-8',
    htm: 'text/html;charset=utf-8'
  };

  const state = {
    clientId: '',
    accessToken: '',
    expiresAt: 0,
    folderId: '',
    autoSync: true,
    busy: false,
    files: [],
    gisPromise: null,
    tokenClient: null
  };

  function safeStorageGet(store, key) {
    try { return store.getItem(key); } catch (_) { return null; }
  }

  function safeStorageSet(store, key, value) {
    try { store.setItem(key, value); } catch (_) {}
  }

  function safeStorageRemove(store, key) {
    try { store.removeItem(key); } catch (_) {}
  }

  function notify(msg) {
    if (typeof window.showPageFlipToast === 'function') {
      window.showPageFlipToast(msg);
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }

  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${dd}/${mm}/${yyyy} ${hh}:${mi}`;
  }

  function getFileExt(name) {
    const clean = String(name || '').toLowerCase();
    const idx = clean.lastIndexOf('.');
    return idx >= 0 ? clean.slice(idx + 1) : '';
  }

  function inferMimeType(file) {
    if (file && file.type) return file.type;
    const ext = getFileExt(file && file.name);
    return MIME_BY_EXT[ext] || 'application/octet-stream';
  }

  function sanitizeDriveFileName(name, fallbackExt = 'txt') {
    const clean = String(name || '').trim().replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_');
    if (!clean) return `Truyen_${Date.now()}.${fallbackExt}`;
    return clean.includes('.') ? clean : `${clean}.${fallbackExt}`;
  }

  function escapeQueryValue(val) {
    return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  function loadSession() {
    const savedAuto = safeStorageGet(localStorage, AUTO_SYNC_KEY);
    state.autoSync = savedAuto === null ? true : savedAuto === 'true';
    state.folderId = safeStorageGet(localStorage, FOLDER_ID_KEY) || '';
    try {
      const raw = safeStorageGet(sessionStorage, TOKEN_SESSION_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.accessToken && Number(parsed.expiresAt) > Date.now() + 30000) {
        state.accessToken = String(parsed.accessToken);
        state.expiresAt = Number(parsed.expiresAt);
      } else {
        safeStorageRemove(sessionStorage, TOKEN_SESSION_KEY);
      }
    } catch (_) {
      safeStorageRemove(sessionStorage, TOKEN_SESSION_KEY);
    }
  }

  function saveToken(accessToken, expiresInSec) {
    const ttlMs = Math.max(60, Number(expiresInSec) || 3600) * 1000;
    state.accessToken = String(accessToken || '');
    state.expiresAt = Date.now() + ttlMs;
    safeStorageSet(sessionStorage, TOKEN_SESSION_KEY, JSON.stringify({
      accessToken: state.accessToken,
      expiresAt: state.expiresAt
    }));
  }

  function clearSession() {
    const oldToken = state.accessToken;
    state.accessToken = '';
    state.expiresAt = 0;
    state.files = [];
    safeStorageRemove(sessionStorage, TOKEN_SESSION_KEY);
    if (oldToken && window.google?.accounts?.oauth2?.revoke) {
      try { window.google.accounts.oauth2.revoke(oldToken, () => {}); } catch (_) {}
    }
    renderStatusUI();
  }

  function isConnected() {
    return Boolean(state.accessToken && state.expiresAt > Date.now() + 15000);
  }

  function setClientId(clientId) {
    const next = String(clientId || '').trim();
    if (next && next !== state.clientId) {
      state.clientId = next;
      state.tokenClient = null;
    }
    renderStatusUI();
  }

  function ensureGisLoaded() {
    if (window.google?.accounts?.oauth2?.initTokenClient) {
      return Promise.resolve();
    }
    if (state.gisPromise) return state.gisPromise;
    state.gisPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
      if (existing) {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Không tải được Google Identity Services.')), { once: true });
        return;
      }
      const script = document.createElement('script');
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        state.gisPromise = null;
        reject(new Error('Không tải được Google Identity Services.'));
      };
      document.head.appendChild(script);
    });
    return state.gisPromise;
  }

  async function requestAccessToken(prompt = 'consent') {
    if (!state.clientId) {
      throw new Error('Server chưa trả về GOOGLE_CLIENT_ID. Vui lòng kiểm tra cấu hình Google OAuth trong cPanel.');
    }
    await ensureGisLoaded();
    return new Promise((resolve, reject) => {
      state.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: state.clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (!resp || resp.error || !resp.access_token) {
            const msg = resp?.error === 'access_denied'
              ? 'Bạn đã hủy cấp quyền Google Drive.'
              : (resp?.error_description || resp?.error || 'Không lấy được quyền Google Drive.');
            reject(new Error(msg));
            return;
          }
          saveToken(resp.access_token, resp.expires_in);
          renderStatusUI();
          resolve(state.accessToken);
        },
        error_callback: (err) => {
          const msg = err?.type === 'popup_closed'
            ? 'Bạn đã đóng cửa sổ xác thực Google.'
            : 'Không mở được cửa sổ kết nối Google Drive.';
          reject(new Error(msg));
        }
      });
      state.tokenClient.requestAccessToken({ prompt });
    });
  }

  async function driveFetch(url, options = {}) {
    if (!isConnected()) {
      const err = new Error('Phiên Google Drive đã hết hạn. Vui lòng bấm Kết nối Drive lại.');
      err.code = 'AUTH_EXPIRED';
      throw err;
    }
    const headers = Object.assign({}, options.headers || {}, {
      Authorization: `Bearer ${state.accessToken}`
    });
    const resp = await fetch(url, Object.assign({}, options, { headers }));
    if (resp.status === 401) {
      clearSession();
      const err = new Error('Phiên Google Drive đã hết hạn. Vui lòng bấm Kết nối Drive lại.');
      err.code = 'AUTH_EXPIRED';
      throw err;
    }
    return resp;
  }

  async function ensureLibraryFolder() {
    if (state.folderId) {
      try {
        const check = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(state.folderId)}?fields=id,trashed,mimeType`);
        if (check.ok) {
          const meta = await check.json();
          if (meta && meta.id && !meta.trashed && meta.mimeType === 'application/vnd.google-apps.folder') {
            return meta.id;
          }
        }
      } catch (err) {
        if (err.code === 'AUTH_EXPIRED') throw err;
      }
      state.folderId = '';
      safeStorageRemove(localStorage, FOLDER_ID_KEY);
    }

    const q = `mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='tdApp' and value='the-deceiver' } and appProperties has { key='tdKind' and value='library-folder' } and trashed = false`;
    const listResp = await driveFetch(`${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`);
    if (listResp.ok) {
      const data = await listResp.json();
      if (Array.isArray(data.files) && data.files.length > 0) {
        state.folderId = data.files[0].id;
        safeStorageSet(localStorage, FOLDER_ID_KEY, state.folderId);
        return state.folderId;
      }
    }

    const createResp = await driveFetch(`${DRIVE_API_BASE}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        name: DRIVE_FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
        appProperties: {
          tdApp: 'the-deceiver',
          tdKind: 'library-folder'
        }
      })
    });
    if (!createResp.ok) {
      throw new Error(`Không tạo được thư mục trên Google Drive (HTTP ${createResp.status}).`);
    }
    const created = await createResp.json();
    state.folderId = created.id;
    safeStorageSet(localStorage, FOLDER_ID_KEY, state.folderId);
    return state.folderId;
  }

  async function findExistingByDocId(docId) {
    if (!docId) return null;
    const q = `appProperties has { key='tdApp' and value='the-deceiver' } and appProperties has { key='tdDocId' and value='${escapeQueryValue(docId)}' } and trashed = false`;
    const resp = await driveFetch(`${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,modifiedTime,appProperties)&pageSize=5`);
    if (!resp.ok) return null;
    const data = await resp.json();
    return Array.isArray(data.files) && data.files.length > 0 ? data.files[0] : null;
  }

  async function uploadMultipart(metadata, blob, mimeType) {
    const boundary = `td_boundary_${Date.now().toString(36)}`;
    const headerPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`;
    const footerPart = `\r\n--${boundary}--`;
    const body = new Blob([headerPart, blob, footerPart], { type: `multipart/related; boundary=${boundary}` });

    const resp = await driveFetch(`${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,size,modifiedTime,mimeType,appProperties`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
    if (!resp.ok) {
      throw new Error(`Tải lên Google Drive thất bại (HTTP ${resp.status}).`);
    }
    return resp.json();
  }

  async function uploadResumable(metadata, blob, mimeType) {
    const initResp = await driveFetch(`${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,size,modifiedTime,mimeType,appProperties`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(blob.size)
      },
      body: JSON.stringify(metadata)
    });
    if (!initResp.ok) {
      throw new Error(`Không khởi tạo được phiên tải lên Drive (HTTP ${initResp.status}).`);
    }
    const uploadUrl = initResp.headers.get('Location');
    if (!uploadUrl) {
      throw new Error('Google Drive không trả về địa chỉ tải lên.');
    }
    const putResp = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: blob
    });
    if (!putResp.ok) {
      throw new Error(`Tải file lớn lên Drive thất bại (HTTP ${putResp.status}).`);
    }
    return putResp.json();
  }

  async function uploadFile(file, documentId, options = {}) {
    if (!file || !isConnected()) return null;
    const silent = Boolean(options.silent);
    const existing = await findExistingByDocId(documentId);
    if (existing) {
      if (!silent) notify(`"${file.name}" đã có sẵn trên Google Drive.`);
      return existing;
    }

    const folderId = await ensureLibraryFolder();
    const safeName = sanitizeDriveFileName(file.name, getFileExt(file.name) || 'txt');
    const mimeType = inferMimeType(file);
    const metadata = {
      name: safeName,
      parents: [folderId],
      appProperties: {
        tdApp: 'the-deceiver',
        tdKind: 'story-file',
        tdDocId: String(documentId || ''),
        tdFileType: getFileExt(safeName) || 'txt',
        tdSize: String(file.size || 0)
      }
    };

    if (!silent) notify(`Đang lưu "${safeName}" lên Google Drive...`);
    const uploaded = file.size > MULTIPART_MAX_BYTES
      ? await uploadResumable(metadata, file, mimeType)
      : await uploadMultipart(metadata, file, mimeType);
    if (!silent) notify(`Đã lưu "${safeName}" lên Google Drive.`);
    return uploaded;
  }

  function uploadFileIfEnabled(file, documentId) {
    if (!file || !state.autoSync || !isConnected()) return Promise.resolve(null);
    return uploadFile(file, documentId, { silent: false }).catch((err) => {
      console.warn('Google Drive auto-upload failed:', err);
      notify(`Lưu Drive chưa thành công: ${err.message}`);
      return null;
    });
  }

  async function listLibraryFiles() {
    const q = `appProperties has { key='tdApp' and value='the-deceiver' } and appProperties has { key='tdKind' and value='story-file' } and trashed = false`;
    const resp = await driveFetch(`${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,modifiedTime,appProperties)&orderBy=modifiedTime desc&pageSize=100`);
    if (!resp.ok) {
      throw new Error(`Không đọc được danh sách file trên Drive (HTTP ${resp.status}).`);
    }
    const data = await resp.json();
    state.files = Array.isArray(data.files) ? data.files : [];
    return state.files;
  }

  async function downloadFileToReader(meta) {
    if (!meta || !meta.id) return;
    setModalStatus(`Đang tải "${meta.name}" từ Google Drive...`);
    const resp = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(meta.id)}?alt=media`);
    if (!resp.ok) {
      throw new Error(`Không tải được file từ Drive (HTTP ${resp.status}).`);
    }
    const blob = await resp.blob();
    const ext = meta.appProperties?.tdFileType || getFileExt(meta.name) || 'txt';
    const mimeType = meta.mimeType && meta.mimeType !== 'application/octet-stream'
      ? meta.mimeType
      : (MIME_BY_EXT[ext] || 'application/octet-stream');
    const file = new File([blob], meta.name, { type: mimeType });

    closeModal();
    if (typeof window.showPortalUploadProgress === 'function') {
      window.showPortalUploadProgress(`Đang mở: ${file.name}`, 'Đang xử lý file tải từ Google Drive...', 15);
    }
    if (typeof window.processDocumentFile === 'function') {
      await window.processDocumentFile(file, { skipDriveUpload: true });
    }
    if (typeof window.updatePortalUploadProgress === 'function') {
      window.updatePortalUploadProgress(100, 'Đã nạp truyện từ Google Drive!');
    }
    setTimeout(() => {
      if (typeof window.hidePortalUploadProgress === 'function') window.hidePortalUploadProgress();
      if (typeof window.hideLoading === 'function') window.hideLoading();
    }, 350);
    if (typeof window.updatePortalUploadUI === 'function') {
      await window.updatePortalUploadUI();
    }
    notify(`Đã tải "${file.name}" từ Google Drive về máy.`);
  }

  async function deleteLibraryFile(meta) {
    if (!meta || !meta.id) return;
    if (!window.confirm(`Xóa "${meta.name}" khỏi Google Drive của bạn?\n(Bản đã lưu trên máy này vẫn được giữ nguyên.)`)) {
      return;
    }
    const resp = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(meta.id)}`, {
      method: 'DELETE'
    });
    if (!resp.ok && resp.status !== 204 && resp.status !== 404) {
      throw new Error(`Không xóa được file trên Drive (HTTP ${resp.status}).`);
    }
    state.files = state.files.filter((f) => f.id !== meta.id);
    await renderModalList();
    setModalStatus(`Đã xóa "${meta.name}" trên Google Drive.`);
  }

  async function backupActiveTextDoc() {
    if (typeof window.getActiveDocumentForDrive !== 'function') {
      setModalStatus('Chưa có truyện nào đang mở trên máy.', true);
      return;
    }
    const doc = window.getActiveDocumentForDrive();
    if (!doc || !doc.rawText) {
      setModalStatus('Truyện đang mở không có dữ liệu văn bản thô để đẩy lên Drive. Hãy nạp lại file gốc 1 lần.', true);
      return;
    }
    const baseName = doc.documentName || 'Truyen_da_nap';
    const fileName = baseName.toLowerCase().endsWith('.txt') ? baseName : `${baseName.replace(/\.(pdf|epub|html?)$/i, '')}.txt`;
    const file = new File([doc.rawText], fileName, { type: 'text/plain;charset=utf-8' });
    setModalStatus(`Đang sao lưu "${fileName}" lên Google Drive...`);
    await uploadFile(file, doc.documentId, { silent: true });
    await refreshModalFiles();
    setModalStatus(`Đã sao lưu "${fileName}" lên Google Drive.`);
  }

  function setModalStatus(text, isError = false) {
    const el = document.getElementById('gdrive-modal-status');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', Boolean(isError));
  }

  async function getLocalDocIds() {
    if (typeof window.listDocumentCaches !== 'function') return new Set();
    try {
      const list = await window.listDocumentCaches();
      return new Set((list || []).map((rec) => rec.documentId).filter(Boolean));
    } catch (_) {
      return new Set();
    }
  }

  async function renderModalList() {
    const listEl = document.getElementById('gdrive-file-list');
    const emptyEl = document.getElementById('gdrive-empty');
    if (!listEl || !emptyEl) return;

    const localIds = await getLocalDocIds();
    listEl.textContent = '';

    if (!state.files.length) {
      emptyEl.hidden = false;
      listEl.hidden = true;
      return;
    }

    emptyEl.hidden = true;
    listEl.hidden = false;

    const frag = document.createDocumentFragment();
    state.files.forEach((meta) => {
      const row = document.createElement('div');
      row.className = 'gdrive-file-row';

      const info = document.createElement('div');
      info.className = 'gdrive-file-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'gdrive-file-name';
      nameEl.textContent = meta.name || 'Không tên';
      nameEl.title = meta.name || '';

      const metaLine = document.createElement('div');
      metaLine.className = 'gdrive-file-meta';
      const parts = [];
      if (meta.size) parts.push(formatBytes(meta.size));
      const dt = formatDate(meta.modifiedTime);
      if (dt) parts.push(dt);
      const docId = meta.appProperties?.tdDocId || '';
      if (docId && localIds.has(docId)) parts.push('Đã có trên máy');
      metaLine.textContent = parts.join(' · ');

      info.appendChild(nameEl);
      info.appendChild(metaLine);

      const actions = document.createElement('div');
      actions.className = 'gdrive-file-actions';

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'gdrive-btn gdrive-btn-primary';
      dlBtn.textContent = docId && localIds.has(docId) ? 'Tải lại' : 'Tải về đọc';
      dlBtn.addEventListener('click', async () => {
        dlBtn.disabled = true;
        try {
          await downloadFileToReader(meta);
        } catch (err) {
          setModalStatus(err.message, true);
          dlBtn.disabled = false;
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'gdrive-btn gdrive-btn-ghost';
      delBtn.textContent = 'Xóa';
      delBtn.addEventListener('click', async () => {
        delBtn.disabled = true;
        try {
          await deleteLibraryFile(meta);
        } catch (err) {
          setModalStatus(err.message, true);
        } finally {
          delBtn.disabled = false;
        }
      });

      actions.appendChild(dlBtn);
      actions.appendChild(delBtn);

      row.appendChild(info);
      row.appendChild(actions);
      frag.appendChild(row);
    });
    listEl.appendChild(frag);
  }

  async function refreshModalFiles() {
    if (!isConnected()) {
      setModalStatus('Chưa kết nối Google Drive. Bấm "Kết nối Drive" để tiếp tục.', true);
      state.files = [];
      await renderModalList();
      return;
    }
    const refreshBtn = document.getElementById('gdrive-btn-refresh');
    if (refreshBtn) refreshBtn.disabled = true;
    setModalStatus('Đang tải danh sách từ Google Drive...');
    try {
      await listLibraryFiles();
      await renderModalList();
      setModalStatus(`Tìm thấy ${state.files.length} file trong thư mục "${DRIVE_FOLDER_NAME}".`);
    } catch (err) {
      setModalStatus(err.message, true);
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function openModal() {
    const modal = document.getElementById('gdrive-sync-modal');
    if (!modal) return;
    modal.style.display = 'flex';
    modal.classList.add('show');
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('modal-open');
    refreshModalFiles();
  }

  function closeModal() {
    const modal = document.getElementById('gdrive-sync-modal');
    if (!modal) return;
    modal.classList.remove('show');
    modal.style.display = 'none';
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('modal-open');
  }

  function renderStatusUI() {
    const card = document.getElementById('gdrive-sync-card');
    if (!card) return;
    const connected = isConnected();
    card.classList.toggle('is-connected', connected);

    const subtitle = document.getElementById('gdrive-sync-subtitle');
    const connectBtn = document.getElementById('gdrive-btn-connect');
    const openLibBtn = document.getElementById('gdrive-btn-open-library');
    const disconnectBtn = document.getElementById('gdrive-btn-disconnect');
    const autoWrap = document.getElementById('gdrive-auto-wrap');
    const autoChk = document.getElementById('gdrive-auto-checkbox');
    const backupBtn = document.getElementById('gdrive-btn-backup-current');

    if (subtitle) {
      subtitle.textContent = connected
        ? 'Đã kết nối Drive cá nhân — tự lưu bản sao khi nạp file'
        : 'Lưu file truyện lên Drive cá nhân để đổi máy vẫn đọc tiếp';
    }
    if (connectBtn) connectBtn.hidden = connected;
    if (openLibBtn) openLibBtn.hidden = !connected;
    if (disconnectBtn) disconnectBtn.hidden = !connected;
    if (autoWrap) autoWrap.hidden = !connected;
    if (autoChk) autoChk.checked = state.autoSync;
    if (backupBtn) backupBtn.disabled = !connected;
  }

  async function connect() {
    if (state.busy) return;
    state.busy = true;
    const btn = document.getElementById('gdrive-btn-connect');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Đang kết nối...';
    }
    try {
      await requestAccessToken('consent');
      notify('Đã kết nối Google Drive cá nhân.');
      renderStatusUI();
    } catch (err) {
      notify(err.message);
    } finally {
      state.busy = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Kết nối Drive';
      }
    }
  }

  function init() {
    loadSession();
    renderStatusUI();

    document.getElementById('gdrive-btn-connect')?.addEventListener('click', connect);
    document.getElementById('gdrive-btn-open-library')?.addEventListener('click', openModal);
    document.getElementById('gdrive-btn-disconnect')?.addEventListener('click', () => {
      clearSession();
      notify('Đã ngắt kết nối Google Drive.');
    });
    document.getElementById('gdrive-auto-checkbox')?.addEventListener('change', (e) => {
      state.autoSync = Boolean(e.target.checked);
      safeStorageSet(localStorage, AUTO_SYNC_KEY, String(state.autoSync));
    });

    document.getElementById('gdrive-modal-close')?.addEventListener('click', closeModal);
    document.getElementById('gdrive-sync-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'gdrive-sync-modal') closeModal();
    });
    document.getElementById('gdrive-btn-refresh')?.addEventListener('click', refreshModalFiles);
    document.getElementById('gdrive-btn-backup-current')?.addEventListener('click', async () => {
      const btn = document.getElementById('gdrive-btn-backup-current');
      if (btn) btn.disabled = true;
      try {
        await backupActiveTextDoc();
      } catch (err) {
        setModalStatus(err.message, true);
      } finally {
        if (btn) btn.disabled = !isConnected();
      }
    });

    document.addEventListener('keydown', (e) => {
      const modal = document.getElementById('gdrive-sync-modal');
      if (e.key === 'Escape' && modal && modal.classList.contains('show')) {
        closeModal();
      }
    });
  }

  window.GoogleDriveSync = {
    init,
    setClientId,
    connect,
    disconnect: clearSession,
    clearSession,
    isConnected,
    isAutoSyncEnabled: () => state.autoSync,
    uploadFile,
    uploadFileIfEnabled,
    listLibraryFiles,
    openModal,
    closeModal,
    renderStatusUI
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
