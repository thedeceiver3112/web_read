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
  let folderRequest = null;
  let expiryTimer = null;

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
    // Older versions shared a folder ID across all accounts on this device.
    safeStorageRemove(localStorage, 'td_gdrive_folder_id_v1');
    try {
      const raw = safeStorageGet(sessionStorage, TOKEN_SESSION_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.accessToken && Number(parsed.expiresAt) > Date.now() + 30000) {
        state.accessToken = String(parsed.accessToken);
        state.expiresAt = Number(parsed.expiresAt);
        scheduleExpiry();
      } else {
        safeStorageRemove(sessionStorage, TOKEN_SESSION_KEY);
      }
    } catch (_) {
      safeStorageRemove(sessionStorage, TOKEN_SESSION_KEY);
    }
  }

  function saveToken(accessToken, expiresInSec) {
    if (state.accessToken) clearSession(false);
    const ttlMs = (Number(expiresInSec) || 3600) * 1000;
    state.accessToken = String(accessToken || '');
    state.expiresAt = Date.now() + ttlMs;
    scheduleExpiry();
    safeStorageSet(sessionStorage, TOKEN_SESSION_KEY, JSON.stringify({
      accessToken: state.accessToken,
      expiresAt: state.expiresAt
    }));
  }

  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(checkExpiry, Math.max(0, state.expiresAt - Date.now() - 15000));
  }

  function checkExpiry() {
    if (!state.accessToken) return;
    if (isConnected()) return scheduleExpiry();
    clearSession(false);
    notify('Phiên Google Drive đã hết hạn. Hãy kết nối lại để tiếp tục lưu truyện.');
  }

  function clearSession(revoke = true) {
    const oldToken = state.accessToken;
    clearTimeout(expiryTimer);
    state.folderId = '';
    folderRequest = null;
    state.accessToken = '';
    errors.clear();
    uploads.clear();
    deferred = saving = false;
    library = 'loading';
    revision++;
    state.expiresAt = 0;
    state.files = [];
    safeStorageRemove(sessionStorage, TOKEN_SESSION_KEY);
    if (revoke && oldToken && window.google?.accounts?.oauth2?.revoke) {
      try { window.google.accounts.oauth2.revoke(oldToken, () => {}); } catch (_) {}
    }
    if (document.getElementById('gdrive-sync-modal')?.classList.contains('show')) closeModal();
    document.getElementById('gdrive-file-list')?.replaceChildren();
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
    const token = state.accessToken;
    const resp = await fetch(url, Object.assign({}, options, { headers }));
    if (token !== state.accessToken) throw new Error('Phiên Drive đã thay đổi.');
    if (resp.status === 401) {
      clearSession(false);
      const err = new Error('Phiên Google Drive đã hết hạn. Vui lòng bấm Kết nối Drive lại.');
      err.code = 'AUTH_EXPIRED';
      throw err;
    }
    return resp;
  }

  async function extractDriveError(resp, fallback) {
    let reason = '';
    let message = '';
    try {
      const data = await resp.json();
      const errObj = data && data.error ? data.error : {};
      message = String(errObj.message || '').trim();
      if (Array.isArray(errObj.errors) && errObj.errors[0]) {
        reason = String(errObj.errors[0].reason || '').trim();
      }
      if (!reason && Array.isArray(errObj.details)) {
        const info = errObj.details.find((d) => d && d.reason);
        if (info) reason = String(info.reason);
      }
    } catch (_) {}

    if (reason === 'accessNotConfigured' || reason === 'SERVICE_DISABLED' || /has not been used in project|is disabled/i.test(message)) {
      return 'Chưa bật Google Drive API trong Google Cloud Console (APIs & Services → Library → Google Drive API → Enable).';
    }
    if (reason === 'insufficientPermissions' || reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' || /insufficient.*scope/i.test(message)) {
      return 'Thiếu quyền Google Drive (drive.file). Hãy bấm Ngắt → Kết nối Drive lại và tick chọn quyền truy cập Google Drive.';
    }
    if (reason === 'storageQuotaExceeded') {
      return 'Google Drive của bạn đã hết dung lượng lưu trữ.';
    }
    return message ? `${fallback}: ${message}` : fallback;
  }

  function ensureLibraryFolder() {
    if (folderRequest) return folderRequest;
    const task = resolveLibraryFolder(state.accessToken).finally(() => {
      if (folderRequest === task) folderRequest = null;
    });
    folderRequest = task;
    return task;
  }

  async function resolveLibraryFolder(token) {
    if (state.folderId) {
      const check = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(state.folderId)}?fields=id,trashed,mimeType,ownedByMe`);
      if (!check.ok && check.status !== 404) throw new Error(await extractDriveError(check, 'Không kiểm tra được thư mục Drive.'));
      const meta = check.ok ? await check.json() : null;
      if (token !== state.accessToken) throw new Error('Phiên Drive đã thay đổi.');
      if (meta?.ownedByMe && !meta.trashed && meta.mimeType === 'application/vnd.google-apps.folder') return meta.id;
      state.folderId = '';
    }

    const q = `mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='tdApp' and value='the-deceiver' } and appProperties has { key='tdKind' and value='library-folder' } and trashed = false`;
    const listResp = await driveFetch(`${DRIVE_API_BASE}/files?q=${encodeURIComponent(q + " and 'me' in owners")}&fields=files(id,name)&pageSize=5`);
    if (!listResp.ok) throw new Error(await extractDriveError(listResp, 'Không tìm được thư mục Drive.'));
    if (listResp.ok) {
      const data = await listResp.json();
      if (token !== state.accessToken) throw new Error('Phiên Drive đã thay đổi.');
      if (Array.isArray(data.files) && data.files.length > 0) {
        state.folderId = data.files[0].id;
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
      throw new Error(await extractDriveError(createResp, `Không tạo được thư mục trên Google Drive (HTTP ${createResp.status})`));
    }
    const created = await createResp.json();
    if (token !== state.accessToken) throw new Error('Phiên Drive đã thay đổi.');
    state.folderId = created.id;
    return state.folderId;
  }

  async function findExistingByDocId(docId) {
    if (!docId) return null;
    const id = escapeQueryValue(docId);
    const q = `'me' in owners and appProperties has { key='tdApp' and value='the-deceiver' } and trashed = false and (` +
      `appProperties has { key='tdDocId' and value='${id}' } or appProperties has { key='tdContentId' and value='${id}' })`;
    const resp = await driveFetch(`${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,modifiedTime,appProperties)&pageSize=5`);
    if (!resp.ok) throw new Error(await extractDriveError(resp, 'Không kiểm tra được truyện trên Drive.'));
    const data = await resp.json();
    const matches = data.files || [];
    return matches.find(f => f.appProperties?.tdDocId === docId) || matches.find(f => contentId(f) === docId) || null;
  }

  function uploadUrlFor(type, existingId) {
    const suffix = existingId ? '/' + encodeURIComponent(existingId) : '';
    return DRIVE_UPLOAD_BASE + '/files' + suffix + '?uploadType=' + type + '&fields=id,name,size,modifiedTime,mimeType,appProperties';
  }

  async function uploadMultipart(metadata, blob, mimeType, existingId) {
    const boundary = `td_boundary_${Date.now().toString(36)}`;
    const headerPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`;
    const footerPart = `\r\n--${boundary}--`;
    const body = new Blob([headerPart, blob, footerPart], { type: `multipart/related; boundary=${boundary}` });

    const resp = await driveFetch(uploadUrlFor('multipart', existingId), {
      method: existingId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
    if (!resp.ok) {
      throw new Error(await extractDriveError(resp, `Tải lên Google Drive thất bại (HTTP ${resp.status})`));
    }
    return resp.json();
  }

  async function uploadResumable(metadata, blob, mimeType, existingId) {
    const initResp = await driveFetch(uploadUrlFor('resumable', existingId), {
      method: existingId ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(blob.size)
      },
      body: JSON.stringify(metadata)
    });
    if (!initResp.ok) {
      throw new Error(await extractDriveError(initResp, `Không khởi tạo được phiên tải lên Drive (HTTP ${initResp.status})`));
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

  // Keep originals only for this tab. Persistent caches contain extracted text.
  const originals = new Map();
  const uploads = new Map();
  const errors = new Map();
  let books = new Map();
  let library = 'loading';
  let deferred = false;
  let saving = false;
  let revision = 0;

  function setBooks(records) {
    books.clear();
    for (const book of records) {
      const { documentId, documentName, rawText, chunks, processingComplete } = book;
      if (book.onlineStory || book.socialFeedMeta || book.fileType === 'online' || documentId.startsWith('online:')) continue;
      books.set(documentId, { documentId, documentName, processingComplete, rawText, chunks: rawText ? null : chunks });
    }
    renderStatusUI();
  }

  function forgetBook(id) {
    originals.delete(id);
    errors.delete(id);
    books.delete(id);
    renderStatusUI();
  }

  function canSave(book) {
    return originals.has(book.documentId) || (book.processingComplete !== false &&
      Boolean(book.rawText || book.chunks?.some(chunk => chunk.text)));
  }

  function fileFor(book) {
    const original = originals.get(book.documentId);
    if (original) return original;
    if (!canSave(book)) throw new Error('Hãy nạp lại file gốc để lưu truyện đầy đủ.');
    const name = book.documentName.replace(/\.(pdf|epub|html?|txt)$/i, '') + '.txt';
    return new File([book.rawText || book.chunks.map(c => c.text).join('\n')], name, { type: 'text/plain;charset=utf-8' });
  }

  // A text export has different bytes from the original PDF/EPUB. Keep both
  // fingerprints without replacing the reader's local cache for the original.
  function contentId(meta) {
    if (meta.appProperties?.tdFileType !== 'txt') return '';
    return meta.appProperties.tdContentId || safeStorageGet(localStorage, 'td_drive_txt_' + meta.id) || '';
  }

  function needsOriginal(meta, file) {
    return file && meta.appProperties?.tdFileType === 'txt' &&
      ['pdf', 'epub', 'html', 'htm'].includes(getFileExt(file.name));
  }

  function savedBooks() {
    const saved = new Map();
    for (const meta of state.files) {
      const id = meta.appProperties?.tdDocId;
      if (id && !needsOriginal(meta, originals.get(id))) saved.set(id, meta);
      const alias = contentId(meta);
      if (alias && alias !== id) saved.set(alias, meta);
    }
    return saved;
  }

  function pendingBooks(saved = savedBooks()) {
    return [...books.values()].filter(b => canSave(b) && !saved.has(b.documentId) && !uploads.has(b.documentId));
  }

  async function saveOne(id) {
    checkExpiry();
    if (!isConnected() || !books.has(id)) return;
    try {
      await uploadFile(fileFor(books.get(id)), id, { silent: true });
    } catch (err) {
      notify('Chưa lưu được truyện: ' + err.message);
    }
  }

  async function savePending() {
    checkExpiry();
    if (saving || !isConnected()) return;
    if (library === 'error') return checkLibrary();
    const token = state.accessToken;
    saving = true;
    renderBooks();
    try {
      for (const book of pendingBooks()) {
        if (token !== state.accessToken || !isConnected()) break;
        await saveOne(book.documentId);
      }
    } finally {
      if (token === state.accessToken) {
        saving = false;
        renderStatusUI();
      }
    }
  }

  function renderBooks() {
    const connected = isConnected();
    const saved = savedBooks();
    document.querySelectorAll('.portal-book-item[data-doc-id]').forEach(row => {
      const id = row.dataset.docId;
      const book = books.get(id);
      let btn = row.querySelector('.drive-book-status');
      if (!connected || !book) {
        btn?.remove();
        return;
      }
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'drive-book-status';
        btn.addEventListener('click', e => {
          e.stopPropagation();
          saveOne(id);
        });
        row.querySelector('.portal-book-details').append(btn);
      }
      const format = originals.has(id) ? '' : ' (TXT)';
      const meta = saved.get(id);
      const [status, label] = meta ? ['saved', '✓ Đã lưu trên Drive' + (/\.txt$/i.test(meta.name) ? ' (TXT)' : '')]
        : uploads.has(id) ? ['saving', 'Đang lưu…']
        : errors.has(id) ? ['error', 'Lưu lỗi · Thử lại' + format]
        : !canSave(book) ? ['missing', 'Cần nạp lại file gốc']
        : library === 'loading' ? ['checking', 'Đang kiểm tra Drive…']
        : library === 'error' ? ['unknown', 'Chưa kiểm tra được Drive']
        : ['pending', 'Chưa lưu · Lưu lên Drive' + format];
      btn.dataset.state = status;
      btn.textContent = label;
      btn.title = errors.get(id) || label;
      btn.disabled = saving || !['pending', 'error'].includes(status);
    });
    const panel = document.getElementById('gdrive-pending');
    const pending = pendingBooks(saved);
    const error = library === 'error';
    panel.hidden = !connected || !books.size || deferred || (!error && !saving &&
      (library !== 'ready' || !pending.length));
    const txt = pending.filter(b => !originals.has(b.documentId)).length;
    document.getElementById('gdrive-pending-text').textContent = error ? 'Không đọc được danh sách trên Drive.'
      : saving ? 'Đang lưu truyện lên Drive…'
      : pending.length + ' truyện chưa lưu trên Drive.' + (txt ? ' ' + txt + ' truyện sẽ lưu dạng TXT.' : '');
    const save = document.getElementById('gdrive-save-all');
    save.textContent = error ? 'Thử lại' : 'Lưu ngay';
    save.disabled = saving;
    document.getElementById('gdrive-later').disabled = saving || error;
  }

  function uploadFile(file, id, options) {
    if (!file || !isConnected()) return Promise.resolve(null);
    const token = state.accessToken;
    if (uploads.has(id)) {
      return uploads.get(id).then(meta => {
        if (meta && token === state.accessToken && needsOriginal(meta, file)) {
          return uploadFile(file, id, options);
        }
        return meta;
      });
    }
    errors.delete(id);
    const task = performUpload(file, id, options, token).then(meta => {
      if (token === state.accessToken && meta) {
        revision++;
        state.files = [meta, ...state.files.filter(f => f.id !== meta.id)];
      }
      return meta;
    }).catch(err => {
      if (token === state.accessToken) errors.set(id, err.message);
      throw err;
    }).finally(() => {
      if (uploads.get(id) === task) uploads.delete(id);
      renderStatusUI();
    });
    uploads.set(id, task);
    renderBooks();
    return task;
  }

  async function performUpload(file, documentId, options = {}, token) {
    if (!file || !isConnected()) return null;
    const silent = Boolean(options.silent);
    const existing = await findExistingByDocId(documentId);
    if (token !== state.accessToken) return null;
    if (existing && !needsOriginal(existing, file)) {
      if (!silent) notify(`"${file.name}" đã có sẵn trên Google Drive.`);
      return existing;
    }

    const folderId = existing ? null : await ensureLibraryFolder();
    if (token !== state.accessToken) return null;
    const safeName = sanitizeDriveFileName(file.name, getFileExt(file.name) || 'txt');
    const mimeType = inferMimeType(file);
    const metadata = {
      name: safeName,
      ...(existing ? { mimeType: mimeType.split(';')[0] } : { parents: [folderId] }),
      appProperties: {
        tdApp: 'the-deceiver',
        tdKind: 'story-file',
        tdDocId: String(documentId || ''),
        tdFileType: getFileExt(safeName) || 'txt',
        tdSize: String(file.size || 0)
      }
    };

    if (existing) {
      // Drive merges appProperties on update. Remove the old TXT alias explicitly.
      metadata.appProperties.tdContentId = null;
    } else if (getFileExt(safeName) === 'txt' && window.createDocumentFingerprint) {
      metadata.appProperties.tdContentId = await window.createDocumentFingerprint(file);
    }
    if (token !== state.accessToken) return null;
    if (!silent) notify(`Đang lưu "${safeName}" lên Google Drive...`);
    const uploaded = file.size > MULTIPART_MAX_BYTES
      ? await uploadResumable(metadata, file, mimeType, existing?.id)
      : await uploadMultipart(metadata, file, mimeType, existing?.id);
    if (token !== state.accessToken) return null;
    if (existing) safeStorageRemove(localStorage, 'td_drive_txt_' + existing.id);
    if (!silent) notify(`Đã lưu "${safeName}" lên Google Drive.`);
    return uploaded;
  }

  function uploadFileIfEnabled(file, documentId) {
    checkExpiry();
    if (file && documentId) originals.set(documentId, file);
    if (!file || !state.autoSync || !isConnected()) return Promise.resolve(null);
    return uploadFile(file, documentId, { silent: false }).catch((err) => {
      console.warn('Google Drive auto-upload failed:', err);
      notify(`Lưu Drive chưa thành công: ${err.message}`);
      return null;
    });
  }

  // Bind automatic saving to the session that started reading this file.
  // A failed parse must never replace a usable text backup.
  function onSuccessfulLoad(file) {
    const token = state.accessToken;
    const enabled = state.autoSync && isConnected();
    return documentId => {
      if (enabled && token === state.accessToken) return uploadFileIfEnabled(file, documentId);
      originals.set(documentId, file);
      renderStatusUI();
    };
  }

  async function listLibraryFiles() {
    const q = `'me' in owners and appProperties has { key='tdApp' and value='the-deceiver' } and appProperties has { key='tdKind' and value='story-file' } and trashed = false`;
    const token = state.accessToken;
    const files = [];
    const start = revision;
    let page = '';
    do {
      const params = new URLSearchParams({ q, fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,appProperties)', orderBy: 'modifiedTime desc', pageSize: '100' });
      if (page) params.set('pageToken', page);
      const resp = await driveFetch(DRIVE_API_BASE + '/files?' + params);
      if (!resp.ok) throw new Error(await extractDriveError(resp, 'Không đọc được danh sách trên Drive.'));
      const data = await resp.json();
      if (token !== state.accessToken) return [];
      files.push(...(data.files || []));
      page = data.nextPageToken;
    } while (page);
    if (start !== revision) return listLibraryFiles();
    state.files = files;
    library = 'ready';
    renderStatusUI();
    return files;
  }

  async function checkLibrary() {
    const token = state.accessToken;
    library = 'loading';
    renderStatusUI();
    try {
      await listLibraryFiles();
    } catch (err) {
      if (token !== state.accessToken) return;
      library = 'error';
      renderStatusUI();
      notify(err.message);
    }
  }

  async function downloadFileToReader(meta) {
    if (!meta || !meta.id) return;
    const token = state.accessToken;
    setModalStatus(`Đang tải "${meta.name}" từ Google Drive...`);
    const resp = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(meta.id)}?alt=media`);
    if (!resp.ok) {
      throw new Error(await extractDriveError(resp, `Không tải được file từ Drive (HTTP ${resp.status})`));
    }
    const blob = await resp.blob();
    if (token !== state.accessToken) return;
    const ext = meta.appProperties?.tdFileType || getFileExt(meta.name) || 'txt';
    const mimeType = meta.mimeType && meta.mimeType !== 'application/octet-stream'
      ? meta.mimeType
      : (MIME_BY_EXT[ext] || 'application/octet-stream');
    const file = new File([blob], meta.name, { type: mimeType });

    closeModal();
    if (typeof window.showPortalUploadProgress === 'function') {
      window.showPortalUploadProgress(`Đang mở: ${file.name}`, 'Đang xử lý file tải từ Google Drive...', 15);
    }
    let documentId;
    try {
      documentId = await window.processDocumentFile(file, { skipDriveUpload: true });
      if (!documentId || token !== state.accessToken) return;
      if (ext === 'txt' && !meta.appProperties?.tdContentId) {
        safeStorageSet(localStorage, 'td_drive_txt_' + meta.id, documentId);
      }
    } finally {
      if (!documentId || token !== state.accessToken) window.hidePortalUploadProgress?.();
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
      throw new Error(await extractDriveError(resp, `Không xóa được file trên Drive (HTTP ${resp.status})`));
    }
    revision++;
    safeStorageRemove(localStorage, 'td_drive_txt_' + meta.id);
    state.files = state.files.filter((f) => f.id !== meta.id);
    renderStatusUI();
    await renderModalList();
    setModalStatus(`Đã xóa "${meta.name}" trên Google Drive.`);
  }

  async function backupActiveTextDoc() {
    if (typeof window.getActiveDocumentForDrive !== 'function') {
      setModalStatus('Chưa có truyện nào đang mở trên máy.', true);
      return;
    }
    const doc = window.getActiveDocumentForDrive();
    if (!doc) return;
    const file = fileFor(doc);
    const fileName = file.name;
    setModalStatus('Đang lưu ' + fileName + ' lên Google Drive…');
    const uploaded = await uploadFile(file, doc.documentId, { silent: true });
    if (!uploaded) return checkExpiry();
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
      const hasLocal = Boolean((docId && localIds.has(docId)) || localIds.has(contentId(meta)));
      const metaText = document.createElement('span');
      metaText.textContent = parts.join(' · ');
      metaLine.appendChild(metaText);

      const pill = document.createElement('span');
      pill.className = `gdrive-row-pill ${hasLocal ? 'is-local' : 'is-cloud'}`;
      pill.textContent = hasLocal ? 'Đã có trên máy' : 'Chưa tải về';
      metaLine.appendChild(pill);

      info.appendChild(nameEl);
      info.appendChild(metaLine);

      const actions = document.createElement('div');
      actions.className = 'gdrive-file-actions';

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'gdrive-btn gdrive-btn-primary';
      dlBtn.textContent = hasLocal ? 'Tải lại' : 'Tải về đọc';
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
    checkExpiry();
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
      setModalStatus(state.files.length
        ? `Đang lưu ${state.files.length} truyện trong thư mục "${DRIVE_FOLDER_NAME}" trên Drive của bạn.`
        : 'Kho Google Drive hiện chưa có truyện nào.');
      renderStatusUI();
    } catch (err) {
      setModalStatus(err.message, true);
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function openModal() {
    const modal = document.getElementById('gdrive-sync-modal');
    if (!modal) return;
    // Keep the fixed dialog outside the portal's stacking context on mobile.
    if (modal.parentElement !== document.body) document.body.appendChild(modal);
    renderStatusUI();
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
    document.getElementById('gdrive-status-badge').hidden = !connected;
    document.getElementById('gdrive-sync-subtitle').hidden = connected;
    document.getElementById('gdrive-btn-connect').hidden = connected;
    const openLibBtn = document.getElementById('gdrive-btn-open-library');
    openLibBtn.hidden = !connected;
    openLibBtn.textContent = state.files.length ? 'Mở Kho Drive (' + state.files.length + ')' : 'Mở Kho Drive';
    document.getElementById('gdrive-btn-disconnect').hidden = !connected;
    document.getElementById('gdrive-auto-wrap').hidden = !connected;
    document.getElementById('gdrive-auto-checkbox').checked = state.autoSync;
    renderBooks();
    const backupBtn = document.getElementById('gdrive-btn-backup-current');
    if (backupBtn) {
      const doc = connected && window.getActiveDocumentForDrive?.();
      const saved = doc && savedBooks().has(doc.documentId);
      backupBtn.disabled = !doc || saved || !canSave(doc) || uploads.has(doc.documentId);
      backupBtn.textContent = saved ? 'Truyện đang mở đã lưu' : 'Lưu truyện đang mở' +
        (doc && !originals.has(doc.documentId) ? ' (TXT)' : '');
    }
  }

  async function connect() {
    if (state.busy) return;
    state.busy = true;
    const btn = document.getElementById('gdrive-btn-connect');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Đang kết nối...';
    }
    notify('Trên cửa sổ Google, hãy tick chọn quyền Google Drive để lưu & tải lại truyện.');
    try {
      await requestAccessToken('consent');
      notify('Đã kết nối Google Drive.');
      await checkLibrary();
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
    window.addEventListener('focus', checkExpiry);
    document.addEventListener('visibilitychange', checkExpiry);
    renderStatusUI();
    if (isConnected()) checkLibrary();
    document.getElementById('gdrive-save-all')?.addEventListener('click', savePending);
    document.getElementById('gdrive-later')?.addEventListener('click', () => {
      deferred = true;
      renderBooks();
    });

    document.getElementById('gdrive-btn-connect')?.addEventListener('click', connect);
    document.getElementById('gdrive-btn-open-library')?.addEventListener('click', openModal);
    document.getElementById('gdrive-btn-help')?.addEventListener('click', () => {
      const guide = document.getElementById('gdrive-inline-guide');
      const helpBtn = document.getElementById('gdrive-btn-help');
      if (!guide || !helpBtn) return;
      const nextHidden = !guide.hidden;
      guide.hidden = nextHidden;
      helpBtn.setAttribute('aria-expanded', String(!nextHidden));
    });
    document.getElementById('gdrive-btn-pick-local')?.addEventListener('click', () => {
      closeModal();
      document.getElementById('portal-file-input')?.click();
    });
    document.getElementById('gdrive-btn-disconnect')?.addEventListener('click', () => {
      clearSession();
      notify('Đã ngắt kết nối Google Drive.');
    });
    document.getElementById('gdrive-auto-checkbox')?.addEventListener('change', (e) => {
      state.autoSync = Boolean(e.target.checked);
      safeStorageSet(localStorage, AUTO_SYNC_KEY, String(state.autoSync));
      renderStatusUI();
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
        renderStatusUI();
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
    setBooks,
    forgetBook,
    setClientId,
    connect,
    disconnect: clearSession,
    clearSession,
    isConnected,
    isAutoSyncEnabled: () => state.autoSync,
    uploadFile,
    uploadFileIfEnabled,
    onSuccessfulLoad,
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
