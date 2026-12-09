'use strict';

const $ = id => document.getElementById(id);
const DEFAULT_SLOTS = { sidebar: 'Cột phải trang chủ', guide: 'Dưới Mẹo (cột hướng dẫn)', footer: 'Cuối trang chủ', rail: 'Cột trái (chỉ màn hình rất rộng)' };
const MAX_OUTPUT_SIDE = 1200;

const state = {
  csrf: '',
  slots: DEFAULT_SLOTS,
  banners: [],
  updatedAt: '',
  filter: 'all',
  selectedId: null,
  dirty: false,
  saving: false,
  crop: null
};

const el = {
  accessState: $('access-state'), accessTitle: $('access-title'), accessMessage: $('access-message'), loginLink: $('login-link'),
  manager: $('manager'), user: $('admin-user'), slotFilter: $('slot-filter'), list: $('banner-list'), empty: $('empty-list'),
  add: $('add-button'), save: $('save-button'), saveStatus: $('save-status'), editor: $('editor'), editorTitle: $('editor-title'),
  enabled: $('f-enabled'), href: $('f-href'), hrefTest: $('f-href-test'), hrefHint: $('f-href-hint'), slot: $('f-slot'),
  imageCurrent: $('image-current'), file: $('f-file'), imageRemove: $('image-remove'), image: $('f-image'),
  title: $('f-title'), description: $('f-description'), button: $('f-button'), start: $('f-start'), end: $('f-end'), note: $('f-note'),
  slotHint: $('f-slot-hint'), preview: $('preview'), remove: $('delete-button'), duplicate: $('duplicate-button'),
  cropper: $('cropper'), cropRatio: $('crop-ratio'), cropOffset: $('crop-offset'), cropZoom: $('crop-zoom'), cropBright: $('crop-bright'),
  cropCanvas: $('crop-canvas'), cropInfo: $('crop-info'), cropCancel: $('crop-cancel'), cropUse: $('crop-use')
};

function showAccess(title, message, { login = false, error = false } = {}) {
  el.accessTitle.textContent = title;
  el.accessMessage.textContent = message;
  el.loginLink.classList.toggle('hidden', !login);
  el.accessState.classList.toggle('error', error);
  el.accessState.classList.remove('hidden');
  el.manager.classList.add('hidden');
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = state.csrf;
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options, headers });
  let data = null;
  try { data = await response.json(); } catch (_) { data = null; }
  if (!response.ok) {
    const error = new Error(data?.error || `Lỗi máy chủ (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data || {};
}

function newId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function httpsUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:' && url.hostname ? url.href : '';
  } catch (_) { return ''; }
}

function isShopee(value) {
  try { return /(^|\.)(shopee\.[a-z.]+|shope\.ee)$/i.test(new URL(value).hostname); } catch (_) { return false; }
}

function selected() {
  return state.banners.find(b => b.id === state.selectedId) || null;
}

function markDirty() {
  state.dirty = true;
  el.save.disabled = state.saving;
  el.saveStatus.textContent = 'Có thay đổi chưa lưu';
  el.saveStatus.classList.add('unsaved');
}

function markClean(message) {
  state.dirty = false;
  el.save.disabled = true;
  el.saveStatus.textContent = message;
  el.saveStatus.classList.remove('unsaved');
}

function bannerProblem(banner) {
  if (!httpsUrl(banner.href)) return 'Thiếu link https://';
  if (banner.image && !banner.image.startsWith('/api/affiliate/image/') && !httpsUrl(banner.image)) return 'Link ảnh sai';
  if (banner.startAt && banner.endAt && banner.endAt < banner.startAt) return 'Ngày kết thúc trước ngày bắt đầu';
  return '';
}

function scheduleLabel(banner) {
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  if (!banner.enabled) return { text: 'Đang tắt', kind: 'off' };
  if (banner.startAt && today < banner.startAt) return { text: `Hiện từ ${banner.startAt}`, kind: 'wait' };
  if (banner.endAt && today > banner.endAt) return { text: 'Đã hết hạn', kind: 'off' };
  return { text: 'Đang hiện', kind: 'on' };
}

function renderFilter() {
  const counts = {};
  for (const b of state.banners) counts[b.slot] = (counts[b.slot] || 0) + 1;
  const options = [['all', `Tất cả (${state.banners.length})`], ...Object.entries(state.slots).map(([key, label]) => [key, `${label} (${counts[key] || 0})`])];
  el.slotFilter.replaceChildren(...options.map(([key, label]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.className = key === state.filter ? 'active' : '';
    button.addEventListener('click', () => { state.filter = key; renderAll(); });
    return button;
  }));
}

function renderList() {
  const visible = state.banners.filter(b => state.filter === 'all' || b.slot === state.filter);
  el.empty.classList.toggle('hidden', visible.length > 0);
  el.list.replaceChildren(...visible.map(banner => {
    const index = state.banners.indexOf(banner);
    const item = document.createElement('li');
    item.className = 'banner-item' + (banner.id === state.selectedId ? ' selected' : '');
    item.dataset.id = banner.id;

    const thumb = document.createElement('div');
    thumb.className = 'banner-thumb';
    if (banner.image) {
      const img = document.createElement('img');
      img.src = banner.image;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      thumb.append(img);
    } else {
      thumb.textContent = 'Không ảnh';
    }

    const body = document.createElement('button');
    body.type = 'button';
    body.className = 'banner-body';
    const title = document.createElement('strong');
    title.textContent = banner.title || '(Chưa có tiêu đề)';
    const meta = document.createElement('span');
    meta.className = 'banner-meta';
    const status = scheduleLabel(banner);
    const problem = bannerProblem(banner);
    const badge = document.createElement('span');
    badge.className = `badge ${problem ? 'bad' : status.kind}`;
    badge.textContent = problem || status.text;
    meta.append(badge, document.createTextNode(` ${state.slots[banner.slot] || banner.slot}`));
    const link = document.createElement('span');
    link.className = 'banner-link';
    link.textContent = banner.href || '—';
    body.append(title, meta, link);
    body.addEventListener('click', () => select(banner.id));

    const tools = document.createElement('div');
    tools.className = 'banner-tools';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = banner.enabled;
    toggle.title = banner.enabled ? 'Tắt banner' : 'Bật banner';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.addEventListener('change', () => { banner.enabled = toggle.checked; markDirty(); renderAll(); });
    const up = iconButton('↑', 'Đưa lên', index === 0, () => move(index, -1));
    const down = iconButton('↓', 'Đưa xuống', index === state.banners.length - 1, () => move(index, 1));
    tools.append(toggle, up, down);

    item.append(thumb, body, tools);
    return item;
  }));
}

function iconButton(label, title, disabled, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button';
  button.textContent = label;
  button.title = title;
  button.setAttribute('aria-label', title);
  button.disabled = disabled;
  button.addEventListener('click', onClick);
  return button;
}

function move(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= state.banners.length) return;
  const [item] = state.banners.splice(index, 1);
  state.banners.splice(target, 0, item);
  markDirty();
  renderAll();
}

function renderEditor() {
  const banner = selected();
  el.editor.classList.toggle('hidden', !banner);
  if (!banner) return;
  el.editorTitle.textContent = banner.title ? `Sửa: ${banner.title}` : 'Banner mới';
  el.enabled.checked = banner.enabled;
  if (document.activeElement !== el.href) el.href.value = banner.href;
  el.slot.value = banner.slot;
  const footerCount = state.banners.filter(b => b.slot === 'footer' && b.enabled).length;
  el.slotHint.textContent = {
    footer: `Cuối trang hiện tất cả banner đang bật thành các thẻ nhỏ cạnh nhau, theo thứ tự trong danh sách (tối đa 8, hiện có ${footerCount}). Ảnh nên ngang 4:3.`,
    sidebar: 'Nhiều banner ở cột phải thì mỗi lần tải trang hiện ngẫu nhiên 1 cái.',
    guide: 'Hiện ngay dưới ô Mẹo ở cột hướng dẫn. Nhiều banner thì mỗi lần tải trang hiện ngẫu nhiên 1 cái; ảnh ngang 16:9 phù hợp nhất.',
    rail: 'Cột trái chỉ hiện trên màn hình rất rộng (từ 1880px). Nhiều banner thì hiện ngẫu nhiên 1 cái.'
  }[banner.slot] || '';
  if (document.activeElement !== el.image) el.image.value = banner.image.startsWith('/api/') ? '' : banner.image;
  for (const [input, key] of [[el.title, 'title'], [el.description, 'description'], [el.button, 'buttonText'], [el.start, 'startAt'], [el.end, 'endAt'], [el.note, 'note']]) {
    if (document.activeElement !== input) input.value = banner[key] || '';
  }
  const href = httpsUrl(banner.href);
  el.hrefTest.href = href || '#';
  el.hrefTest.classList.toggle('disabled', !href);
  el.href.classList.toggle('invalid', !href && banner.href !== '');
  if (!banner.href) {
    el.hrefHint.textContent = 'Dán link rút gọn từ Shopee Affiliate (s.shopee.vn/…) hoặc link sản phẩm có gắn mã.';
    el.hrefHint.className = 'hint';
  } else if (!href) {
    el.hrefHint.textContent = 'Link phải bắt đầu bằng https://';
    el.hrefHint.className = 'hint bad';
  } else if (!isShopee(href)) {
    el.hrefHint.textContent = 'Link này không phải Shopee. Vẫn lưu được nếu bạn chắc chắn.';
    el.hrefHint.className = 'hint warn';
  } else {
    el.hrefHint.textContent = 'Link Shopee hợp lệ.';
    el.hrefHint.className = 'hint ok';
  }
  el.imageCurrent.replaceChildren();
  if (banner.image) {
    const img = document.createElement('img');
    img.src = banner.image;
    img.alt = 'Ảnh banner hiện tại';
    img.referrerPolicy = 'no-referrer';
    el.imageCurrent.append(img);
  } else {
    const span = document.createElement('span');
    span.textContent = 'Chưa có ảnh';
    el.imageCurrent.append(span);
  }
  el.imageRemove.disabled = !banner.image;
  renderPreview(banner);
}

function previewCard(banner, compact) {
  const card = document.createElement('div');
  card.className = compact ? 'affiliate-banner affiliate-card' : 'affiliate-banner';
  const add = (tag, cls, text) => { const node = document.createElement(tag); node.className = cls; node.textContent = text; card.append(node); };
  if (!compact) add('span', 'affiliate-banner-label', 'TIẾP THỊ LIÊN KẾT');
  if (banner.image) {
    const img = document.createElement('img');
    img.className = 'affiliate-banner-image';
    img.src = banner.image;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    card.append(img);
  }
  const title = banner.title || (banner.image ? '' : 'Khám phá sản phẩm trên Shopee');
  const description = banner.description || (banner.image ? '' : 'Mua hàng qua liên kết để ủng hộ website.');
  if (title) add('strong', 'affiliate-banner-title', title);
  if (description) add('span', 'affiliate-banner-description', description);
  add('span', 'affiliate-banner-cta', banner.buttonText || 'Xem trên Shopee ↗');
  if (!compact) add('small', 'affiliate-banner-note', 'Mở Shopee trong tab mới');
  return card;
}

function renderPreview(banner) {
  el.preview.className = `preview preview-slot-${banner.slot}`;
  if (banner.slot !== 'footer') {
    el.preview.replaceChildren(previewCard(banner, false));
    return;
  }
  // Footer: show the whole row as visitors will see it, with the edited card outlined.
  const row = state.banners.filter(b => b.slot === 'footer' && (b.enabled || b.id === banner.id)).slice(0, 8);
  const grid = document.createElement('div');
  grid.className = 'affiliate-grid';
  const label = document.createElement('span');
  label.className = 'affiliate-banner-label';
  label.textContent = 'TIẾP THỊ LIÊN KẾT';
  const items = document.createElement('div');
  items.className = 'affiliate-grid-items';
  items.append(...row.map(b => {
    const card = previewCard(b, true);
    if (b.id === banner.id) card.classList.add('is-editing');
    return card;
  }));
  grid.append(label, items);
  el.preview.replaceChildren(grid);
}

function renderAll() {
  renderFilter();
  renderList();
  renderEditor();
}

function select(id) {
  closeCropper();
  state.selectedId = id;
  renderAll();
  if (window.matchMedia('(max-width: 900px)').matches) el.editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function update(key, value) {
  const banner = selected();
  if (!banner || banner[key] === value) return;
  banner[key] = value;
  markDirty();
  renderList();
  renderFilter();
  renderEditor();
}

function addBanner(copyFrom = null) {
  const slot = state.filter !== 'all' ? state.filter : 'sidebar';
  const banner = copyFrom
    ? { ...copyFrom, id: newId(), title: copyFrom.title ? `${copyFrom.title} (bản sao)` : '', enabled: false }
    : { id: newId(), slot, enabled: true, title: '', description: '', buttonText: '', href: '', image: '', startAt: '', endAt: '', note: '' };
  state.banners.unshift(banner);
  if (state.filter !== 'all' && state.filter !== banner.slot) state.filter = 'all';
  markDirty();
  select(banner.id);
  el.href.focus();
}

async function save() {
  const broken = state.banners.find(b => bannerProblem(b));
  if (broken) {
    select(broken.id);
    el.saveStatus.textContent = `Chưa lưu: ${bannerProblem(broken)}`;
    el.saveStatus.classList.add('unsaved');
    return;
  }
  state.saving = true;
  el.save.disabled = true;
  el.saveStatus.textContent = 'Đang lưu...';
  try {
    const data = await api('/api/admin/affiliate/banners', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ banners: state.banners, baseUpdatedAt: state.updatedAt })
    });
    applyData(data);
    markClean(`Đã lưu lúc ${new Date().toLocaleTimeString('vi-VN')}. Trang chủ cập nhật trong khoảng 1 phút.`);
  } catch (error) {
    el.saveStatus.textContent = `Không lưu được: ${error.message}`;
    el.saveStatus.classList.add('unsaved');
    el.save.disabled = false;
  } finally {
    state.saving = false;
  }
}

function applyData(data) {
  state.slots = data.slots && typeof data.slots === 'object' ? data.slots : DEFAULT_SLOTS;
  state.banners = Array.isArray(data.banners) ? data.banners.map(b => ({
    id: String(b.id || newId()), slot: String(b.slot || 'sidebar'), enabled: b.enabled !== false,
    title: b.title || '', description: b.description || '', buttonText: b.buttonText || '', href: b.href || '',
    image: b.image || '', startAt: b.startAt || '', endAt: b.endAt || '', note: b.note || ''
  })) : [];
  state.updatedAt = String(data.updatedAt || '');
  if (!state.banners.some(b => b.id === state.selectedId)) state.selectedId = state.banners[0]?.id || null;
  el.slot.replaceChildren(...Object.entries(state.slots).map(([key, label]) => new Option(label, key)));
  renderAll();
}

/* ---------- Image: pick, crop, zoom, brighten, upload ---------- */

function openCropper(file) {
  if (!file) return;
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    el.saveStatus.textContent = 'Chỉ nhận ảnh JPG, PNG, WebP hoặc GIF';
    return;
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    state.crop = { file, img, url };
    el.cropRatio.value = '0';
    el.cropOffset.value = '50';
    el.cropZoom.value = '100';
    el.cropBright.value = '100';
    el.cropper.classList.remove('hidden');
    drawCrop();
  };
  img.onerror = () => { URL.revokeObjectURL(url); el.saveStatus.textContent = 'Không đọc được file ảnh này'; };
  img.src = url;
}

function closeCropper() {
  if (state.crop) URL.revokeObjectURL(state.crop.url);
  state.crop = null;
  el.cropper.classList.add('hidden');
  el.file.value = '';
}

function cropRect() {
  const { img } = state.crop;
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const ratio = Number(el.cropRatio.value);
  let cw = w;
  let ch = h;
  if (ratio > 0) {
    if (w / h > ratio) { cw = h * ratio; } else { ch = w / ratio; }
  }
  const zoom = Number(el.cropZoom.value) / 100;
  cw /= zoom;
  ch /= zoom;
  const offset = Number(el.cropOffset.value) / 100;
  const slackX = w - cw;
  const slackY = h - ch;
  // The slider moves the frame along whichever axis has room; the other stays centered.
  const sx = slackX >= slackY ? slackX * offset : slackX / 2;
  const sy = slackY > slackX ? slackY * offset : slackY / 2;
  const scale = Math.min(1, MAX_OUTPUT_SIDE / cw, MAX_OUTPUT_SIDE / ch);
  return { sx, sy, cw, ch, outW: Math.max(1, Math.round(cw * scale)), outH: Math.max(1, Math.round(ch * scale)) };
}

function isUntouched() {
  return el.cropRatio.value === '0' && el.cropZoom.value === '100' && el.cropBright.value === '100';
}

function drawCrop() {
  if (!state.crop) return;
  const r = cropRect();
  const canvas = el.cropCanvas;
  canvas.width = r.outW;
  canvas.height = r.outH;
  const ctx = canvas.getContext('2d');
  ctx.filter = `brightness(${el.cropBright.value}%)`;
  ctx.drawImage(state.crop.img, r.sx, r.sy, r.cw, r.ch, 0, 0, r.outW, r.outH);
  const gifNote = state.crop.file.type === 'image/gif' && isUntouched() ? ' · GIF động giữ nguyên' : '';
  el.cropInfo.textContent = `${r.outW} × ${r.outH}px${gifNote}`;
}

function canvasBlob() {
  return new Promise(resolve => {
    el.cropCanvas.toBlob(blob => {
      if (blob && blob.type === 'image/webp') return resolve(blob);
      el.cropCanvas.toBlob(resolve, 'image/jpeg', 0.88);
    }, 'image/webp', 0.86);
  });
}

async function useCrop() {
  const banner = selected();
  if (!state.crop || !banner) return;
  el.cropUse.disabled = true;
  el.cropInfo.textContent = 'Đang tải ảnh lên...';
  try {
    const keepOriginal = state.crop.file.type === 'image/gif' && isUntouched();
    const blob = keepOriginal ? state.crop.file : await canvasBlob();
    if (!blob) throw new Error('Trình duyệt không xuất được ảnh');
    if (blob.size > 3 * 1024 * 1024) throw new Error('Ảnh vẫn lớn hơn 3 MB, hãy chọn khung nhỏ hơn');
    const ext = blob.type === 'image/webp' ? 'webp' : blob.type === 'image/gif' ? 'gif' : 'jpg';
    const form = new FormData();
    form.append('image', blob, `banner.${ext}`);
    const data = await api('/api/admin/affiliate/image', { method: 'POST', body: form });
    closeCropper();
    update('image', data.url);
  } catch (error) {
    el.cropInfo.textContent = `Lỗi: ${error.message}`;
  } finally {
    el.cropUse.disabled = false;
  }
}

/* ---------- Wiring ---------- */

function bindInputs() {
  el.add.addEventListener('click', () => addBanner());
  el.save.addEventListener('click', save);
  el.duplicate.addEventListener('click', () => { const b = selected(); if (b) addBanner(b); });
  el.remove.addEventListener('click', () => {
    const banner = selected();
    if (!banner) return;
    if (el.remove.dataset.confirm !== banner.id) {
      el.remove.dataset.confirm = banner.id;
      el.remove.classList.add('confirm');
      el.remove.textContent = 'Bấm lần nữa để xóa';
      setTimeout(() => { if (el.remove.dataset.confirm === banner.id) resetRemove(); }, 4000);
      return;
    }
    resetRemove();
    state.banners = state.banners.filter(b => b.id !== banner.id);
    state.selectedId = null;
    markDirty();
    renderAll();
  });
  el.enabled.addEventListener('change', () => update('enabled', el.enabled.checked));
  el.slot.addEventListener('change', () => update('slot', el.slot.value));
  el.href.addEventListener('input', () => update('href', el.href.value.trim()));
  el.image.addEventListener('input', () => update('image', el.image.value.trim()));
  el.imageRemove.addEventListener('click', () => update('image', ''));
  for (const [input, key] of [[el.title, 'title'], [el.description, 'description'], [el.button, 'buttonText'], [el.note, 'note']]) {
    input.addEventListener('input', () => update(key, input.value));
  }
  el.start.addEventListener('change', () => update('startAt', el.start.value));
  el.end.addEventListener('change', () => update('endAt', el.end.value));
  el.hrefTest.addEventListener('click', event => { if (!httpsUrl(el.href.value)) event.preventDefault(); });
  el.file.addEventListener('change', () => openCropper(el.file.files[0]));
  for (const input of [el.cropRatio, el.cropOffset, el.cropZoom, el.cropBright]) input.addEventListener('input', drawCrop);
  el.cropCancel.addEventListener('click', closeCropper);
  el.cropUse.addEventListener('click', useCrop);
  window.addEventListener('beforeunload', event => { if (state.dirty) { event.preventDefault(); event.returnValue = ''; } });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (state.dirty && !state.saving) save();
    }
  });
}

function resetRemove() {
  delete el.remove.dataset.confirm;
  el.remove.classList.remove('confirm');
  el.remove.textContent = 'Xóa banner';
}

async function initialize() {
  bindInputs();
  try {
    const status = await api('/api/auth/status');
    if (!status.enabled) {
      showAccess('Đăng nhập chưa được bật', 'Server chưa cấu hình Google login và database nên chưa dùng được trang quản trị.', { error: true });
      return;
    }
    if (!status.authenticated) {
      showAccess('Cần đăng nhập', 'Đăng nhập bằng tài khoản Google quản trị để sửa banner.', { login: true });
      return;
    }
    state.csrf = status.csrfToken || '';
    el.user.textContent = status.user?.displayName || status.user?.email || '';
    const data = await api('/api/admin/affiliate/banners');
    applyData(data);
    markClean(data.updatedAt ? `Lần lưu gần nhất: ${data.updatedBy || ''}` : 'Chưa lưu lần nào');
    el.accessState.classList.add('hidden');
    el.manager.classList.remove('hidden');
  } catch (error) {
    if (error.status === 401) {
      showAccess('Cần đăng nhập', 'Phiên đăng nhập đã hết hạn.', { login: true });
    } else if (error.status === 403) {
      showAccess('Không có quyền truy cập', error.message, { error: true });
    } else {
      showAccess('Không tải được dữ liệu', error.message, { error: true });
    }
  }
}

initialize();
