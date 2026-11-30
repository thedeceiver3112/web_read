const { test, expect } = require('@playwright/test');

const admin = { enabled: true, authenticated: true, csrfToken: 'csrf-123', user: { email: 'nguyentranhaiphong2@gmail.com', displayName: 'Hai Phong' } };
const slots = { sidebar: 'Cột phải trang chủ', footer: 'Cuối trang chủ', rail: 'Cột trái (chỉ màn hình rất rộng)' };
const json = body => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

test('asks for Google login before showing the banner manager', async ({ page }) => {
  await page.route('**/api/auth/status', route => route.fulfill(json({ enabled: true, authenticated: false })));
  await page.goto('/admin-banners.html');
  await expect(page.getByRole('heading', { name: 'Cần đăng nhập' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Đăng nhập Google' })).toHaveAttribute('href', /return=%2Fadmin-banners\.html/);
  await expect(page.locator('#manager')).toBeHidden();
});

test('blocks a signed-in account that is not an admin', async ({ page }) => {
  await page.route('**/api/auth/status', route => route.fulfill(json({ ...admin, user: { email: 'viewer@example.com' } })));
  await page.route('**/api/admin/affiliate/banners', route => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Tài khoản này không có quyền quản lý banner' }) }));
  await page.goto('/admin-banners.html');
  await expect(page.getByRole('heading', { name: 'Không có quyền truy cập' })).toBeVisible();
  await expect(page.locator('#manager')).toBeHidden();
});

test('admin adds a Shopee banner, uploads a cropped image and saves with CSRF', async ({ page }) => {
  let saved = null;
  let uploadHeaders = null;
  await page.route('**/api/auth/status', route => route.fulfill(json(admin)));
  await page.route('**/api/admin/affiliate/banners', async route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().headers()['x-csrf-token']).toBe('csrf-123');
      saved = route.request().postDataJSON();
      return route.fulfill(json({ ok: true, slots, banners: saved.banners, updatedAt: 'v2', updatedBy: admin.user.email }));
    }
    return route.fulfill(json({ ok: true, slots, banners: [], updatedAt: 'v1', updatedBy: '' }));
  });
  await page.route('**/api/admin/affiliate/image', route => {
    uploadHeaders = route.request().headers();
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ ok: true, url: '/api/affiliate/image/' + 'a'.repeat(32) + '.webp' }) });
  });

  await page.goto('/admin-banners.html');
  await expect(page.locator('#manager')).toBeVisible();
  await expect(page.locator('#save-button')).toBeDisabled();
  await page.getByRole('button', { name: '+ Thêm banner' }).click();

  await page.locator('#f-href').fill('http://not-secure.example');
  await expect(page.locator('#f-href-hint')).toHaveText('Link phải bắt đầu bằng https://');
  await page.locator('#save-button').click();
  await expect(page.locator('#save-status')).toContainText('Thiếu link https://');
  expect(saved).toBeNull();

  await page.locator('#f-href').fill('https://s.shopee.vn/AbC123');
  await expect(page.locator('#f-href-hint')).toHaveText('Link Shopee hợp lệ.');
  await page.locator('#f-title').fill('Sách hay giảm 40%');
  await expect(page.locator('#preview .affiliate-banner-title')).toHaveText('Sách hay giảm 40%');

  // 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('#f-file').setInputFiles({ name: 'pic.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('#cropper')).toBeVisible();
  await page.locator('#crop-ratio').selectOption('1');
  await page.getByRole('button', { name: 'Dùng ảnh này' }).click();
  await expect(page.locator('#cropper')).toBeHidden();
  expect(uploadHeaders['x-csrf-token']).toBe('csrf-123');
  await expect(page.locator('#image-current img')).toHaveAttribute('src', /\/api\/affiliate\/image\/a{32}\.webp$/);

  await page.getByRole('button', { name: 'Lưu thay đổi' }).click();
  await expect(page.locator('#save-status')).toContainText('Đã lưu');
  expect(saved.baseUpdatedAt).toBe('v1');
  expect(saved.banners).toHaveLength(1);
  expect(saved.banners[0]).toMatchObject({ slot: 'sidebar', enabled: true, href: 'https://s.shopee.vn/AbC123', title: 'Sách hay giảm 40%' });
  expect(saved.banners[0].image).toMatch(/^\/api\/affiliate\/image\//);
});

test('homepage shows the banner from the API and rejects unsafe links', async ({ page }) => {
  await page.route('**/api/affiliate/banners', route => route.fulfill(json({ banners: [
    { id: 'x1', slot: 'sidebar', title: 'Đèn đọc sách', href: 'https://s.shopee.vn/lamp', image: '' },
    { id: 'x2', slot: 'footer', title: 'Hack', href: 'javascript:alert(1)', image: '' }
  ] })));
  await page.goto('/');
  const sidebar = page.locator('[data-affiliate-slot="sidebar"] a.affiliate-banner');
  await expect(sidebar).toHaveAttribute('href', 'https://s.shopee.vn/lamp');
  await expect(sidebar).toHaveAttribute('rel', /sponsored/);
  await expect(sidebar.locator('.affiliate-banner-title')).toHaveText('Đèn đọc sách');
  await expect(page.locator('[data-affiliate-slot="footer"]')).toBeHidden();
});

test('footer shows every footer banner side by side, in admin order', async ({ page }) => {
  const footer = Array.from({ length: 10 }, (_, i) => ({ id: `f${i}`, slot: 'footer', title: `Sản phẩm ${i + 1}`, href: `https://s.shopee.vn/p${i}`, image: '' }));
  await page.route('**/api/affiliate/banners', route => route.fulfill(json({ banners: footer })));
  await page.goto('/');
  const cards = page.locator('[data-affiliate-slot="footer"] a.affiliate-card');
  await expect(cards).toHaveCount(8);
  await expect(cards.first()).toHaveAttribute('href', 'https://s.shopee.vn/p0');
  await expect(cards.nth(7).locator('.affiliate-banner-title')).toHaveText('Sản phẩm 8');
});
