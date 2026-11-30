(() => {
  'use strict';
  const script = document.currentScript;
  // Banners are managed in /admin-banners.html and served by the API.
  // The static JSON stays as a fallback for local runs without the PHP API.
  const apiUrl = new URL('/api/affiliate/banners', window.location.origin);
  const fallbackUrl = new URL('affiliate-banners.json', script.src);
  fallbackUrl.search = new URL(script.src).search;
  const slots = new Map([...document.querySelectorAll('[data-affiliate-slot]')]
    .map(element => [element.dataset.affiliateSlot, element]));
  if (!slots.size) return;

  const httpsLink = value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' ? url.href : null;
    } catch (_) { return null; }
  };
  const text = (tag, className, content) => {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = content;
    return element;
  };
  const imageLink = value => {
    try {
      const url = new URL(value, window.location.href);
      return url.protocol === 'https:' || url.origin === window.location.origin ? url.href : null;
    } catch (_) { return null; }
  };
  const loadJson = url => fetch(url, { cache: 'no-store', credentials: 'omit' })
    .then(response => {
      const type = response.headers.get('content-type') || '';
      return response.ok && type.includes('json') ? response.json() : null;
    })
    .then(data => (Array.isArray(data?.banners) ? data : null))
    .catch(() => null);

  // Slots that show every banner side by side instead of one at random.
  const MULTI_SLOTS = { footer: 8 };

  const buildCard = (banner, compact) => {
    const link = document.createElement('a');
    link.className = compact ? 'affiliate-banner affiliate-card' : 'affiliate-banner';
    link.href = banner.safeHref;
    link.target = '_blank';
    link.rel = 'sponsored noopener noreferrer';
    link.dataset.bannerId = typeof banner.id === 'string' ? banner.id : '';
    if (!compact) link.append(text('span', 'affiliate-banner-label', 'TIẾP THỊ LIÊN KẾT'));
    let hasImage = false;
    if (typeof banner.image === 'string' && banner.image) {
      const imageUrl = imageLink(banner.image);
      if (imageUrl) {
        const image = document.createElement('img');
        image.className = 'affiliate-banner-image';
        image.src = imageUrl;
        image.alt = banner.title || '';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.referrerPolicy = 'no-referrer';
        image.addEventListener('error', () => image.remove(), { once: true });
        link.append(image);
        hasImage = true;
      }
    }
    // An image-only banner needs no default copy; a text banner keeps the defaults.
    const title = banner.title || (hasImage ? '' : 'Khám phá sản phẩm trên Shopee');
    const description = banner.description || (hasImage ? '' : 'Mua hàng qua liên kết để ủng hộ website.');
    if (title) link.append(text('strong', 'affiliate-banner-title', title));
    if (description) link.append(text('span', 'affiliate-banner-description', description));
    link.append(text('span', 'affiliate-banner-cta', banner.buttonText || 'Xem trên Shopee ↗'));
    if (!compact) link.append(text('small', 'affiliate-banner-note', 'Mở Shopee trong tab mới'));
    return link;
  };

  const render = (slot, banner) => {
    slot.replaceChildren(buildCard(banner, false));
    slot.hidden = false;
  };

  const renderGrid = (slot, list) => {
    const wrap = document.createElement('div');
    wrap.className = 'affiliate-grid';
    wrap.append(text('span', 'affiliate-banner-label', 'TIẾP THỊ LIÊN KẾT'));
    const items = document.createElement('div');
    items.className = 'affiliate-grid-items';
    items.append(...list.map(banner => buildCard(banner, true)));
    wrap.append(items, text('small', 'affiliate-banner-note', 'Các liên kết mở Shopee trong tab mới'));
    slot.replaceChildren(wrap);
    slot.hidden = false;
  };

  loadJson(apiUrl)
    .then(settings => settings || loadJson(fallbackUrl))
    .then(settings => {
      if (!settings) return;
      const bySlot = new Map();
      for (const banner of settings.banners) {
        if (!banner || banner.enabled === false || !slots.has(banner.slot)) continue;
        const safeHref = typeof banner.href === 'string' && httpsLink(banner.href);
        if (!safeHref) continue;
        if (!bySlot.has(banner.slot)) bySlot.set(banner.slot, []);
        bySlot.get(banner.slot).push({ ...banner, safeHref });
      }
      // Footer shows all its banners in admin order; other slots rotate one at random per page view.
      for (const [slotName, list] of bySlot) {
        const limit = MULTI_SLOTS[slotName];
        if (limit && list.length > 1) renderGrid(slots.get(slotName), list.slice(0, limit));
        else render(slots.get(slotName), list[Math.floor(Math.random() * list.length)]);
      }
    })
    .catch(() => { /* Missing configuration must not affect reading. */ });
})();
