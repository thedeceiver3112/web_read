const { test, expect } = require('@playwright/test');
const JSZip = require('jszip');

function makeRawLineTextFile() {
  const lines = [
    'Dòng 1: Ngọn gió heo may thổi qua con phố nhỏ.',
    'Dòng 2: Ánh nắng ban mai len lỏi qua từng kẽ lá bàng.',
    'Dòng 3: Nam cất bước chân chậm rãi trên con đường quen thuộc về phía tòa nhà văn phòng.',
    'Dòng 4: Một ngày làm việc mới lại bắt đầu cùng những dòng báo cáo và số liệu.',
    'Dòng 5: Anh mở máy tính và chuẩn bị kiểm tra tài liệu đối soát.'
  ];
  return {
    name: 'truyen-ngan.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(lines.join('\n'), 'utf8')
  };
}

async function makeEpubFile(name, content) {
  const zip = new JSZip();
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OEBPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>');
  zip.file('OEBPS/chapter.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${name}</h1><p>${content}</p></body></html>`);
  return {
    name: `${name}.epub`,
    mimeType: 'application/epub+zip',
    buffer: await zip.generateAsync({ type: 'nodebuffer' })
  };
}

test.describe('Layout & Line Customizer Options', () => {
  test('uses Wrap Text as the default for a new user', async ({ page }) => {
    await page.goto('/googlesheets.html');
    await expect(page.locator('#universal-reader-navbar')).toBeVisible();

    const defaults = await page.evaluate(() => ({
      layoutMode: state.layoutMode,
      wrapText: state.wrapText
    }));
    expect(defaults).toEqual({ layoutMode: 'wrap', wrapText: true });
    await expect(page.locator('#gs-btn-wrap')).toHaveClass(/active-toggle/);
    await expect(page.locator('#univ-btn-layout-options')).toHaveCount(0);
  });

  test('allows switching between exact lines and wrap in Reader Tools', async ({ page }, testInfo) => {
    await page.goto('/googlesheets.html');
    await expect(page.locator('#universal-reader-navbar')).toBeVisible();

    // 1. Upload sample text file
    await page.locator('#file-pdf-input').setInputFiles(makeRawLineTextFile());
    await expect(page.locator('#loading-spinner')).toBeHidden({ timeout: 15000 });

    await page.locator('#univ-btn-tools').click();
    await page.locator('#reader-tab-layout').click();
    const menu = page.locator('#reader-tools-modal');
    await expect(menu.locator('[data-tool-layout-mode="wrap"]')).toHaveClass(/active/);

    const exactOpt = menu.locator('[data-tool-layout-mode="exact"]');
    await expect(exactOpt).toBeVisible();
    await exactOpt.click();

    // Check state and CSS applied to story cells
    const layoutMode = await page.evaluate(() => state.layoutMode);
    expect(layoutMode).toBe('exact');

    const firstCell = page.locator('.story-cell').first();
    await expect(firstCell).toBeVisible();
    const whiteSpace = await firstCell.evaluate(el => window.getComputedStyle(el).whiteSpace);
    expect(['nowrap', 'pre']).toContain(whiteSpace);

    // 4. Switch to wrap mode
    const wrapOpt = menu.locator('[data-tool-layout-mode="wrap"]');
    await wrapOpt.click();

    const layoutModeWrap = await page.evaluate(() => state.layoutMode);
    expect(layoutModeWrap).toBe('wrap');

    const whiteSpaceWrap = await firstCell.evaluate(el => window.getComputedStyle(el).whiteSpace);
    expect(whiteSpaceWrap).toBe('normal');

    await expect(menu.locator('.reader-tools-preview-box')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('reader_tools_layout_tab.png') });

    // 6. Verify section-break-row is never rendered in Google Sheets
    await expect(page.locator('.section-break-row')).toHaveCount(0);

    // 7. Switch to Excel theme and verify section-break-row is also absent
    await page.goto('/excel.html');
    await expect(page.locator('.section-break-row')).toHaveCount(0);
  });

  test('keeps the active EPUB content when rechunking after another book', async ({ page }) => {
    await page.goto('/googlesheets.html');

    await page.locator('#file-pdf-input').setInputFiles({
      name: 'truyen-cu.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('NOI_DUNG_TRUYEN_CU. Chi tiet chi thuoc truyen cu.', 'utf8')
    });
    await expect(page.locator('#loading-spinner')).toBeHidden({ timeout: 15000 });

    const epub = await makeEpubFile(
      'Nhung Tu Nhan Cua Dia Ly',
      'NOI_DUNG_TRUYEN_DIA_LY. Bien gioi va dia hinh anh huong den cac quoc gia.'
    );
    await page.locator('#file-pdf-input').setInputFiles(epub);
    await expect(page.locator('#loading-spinner')).toBeHidden({ timeout: 15000 });
    await expect(page.locator('#univ-file-name')).toContainText('Nhung Tu Nhan Cua Dia Ly.epub');
    await expect(page.locator('#story-tbody')).toContainText('NOI_DUNG_TRUYEN_DIA_LY');

    await page.locator('#univ-btn-tools').click();
    await page.locator('#reader-tab-layout').click();
    await page.locator('[data-tool-chunk-mode="sentence"]').click();

    await expect(page.locator('#univ-file-name')).toContainText('Nhung Tu Nhan Cua Dia Ly.epub');
    await expect(page.locator('#story-tbody')).toContainText('NOI_DUNG_TRUYEN_DIA_LY');
    await expect(page.locator('#story-tbody')).not.toContainText('NOI_DUNG_TRUYEN_CU');
    const rawText = await page.evaluate(() => state.rawText);
    expect(rawText).toContain('NOI_DUNG_TRUYEN_DIA_LY');
    expect(rawText).not.toContain('NOI_DUNG_TRUYEN_CU');
  });
});
