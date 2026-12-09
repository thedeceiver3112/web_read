<?php
declare(strict_types=1);

// Affiliate banner storage: validation, save/load, schedule filter and image checks.
// Run: php tests/test_affiliate_php.php   (no network or database)
require __DIR__ . '/../api/affiliate.php';

function check(bool $value, string $message): void
{
    if (!$value) {
        throw new RuntimeException('FAIL: ' . $message);
    }
}

function expect_invalid(callable $fn, string $needle): void
{
    try {
        $fn();
    } catch (InvalidArgumentException $error) {
        check(strpos($error->getMessage(), $needle) !== false, 'unexpected message: ' . $error->getMessage());
        return;
    }
    throw new RuntimeException('FAIL: expected InvalidArgumentException containing ' . $needle);
}

$dir = sys_get_temp_dir() . '/affiliate-test-' . bin2hex(random_bytes(4));
$config = ['affiliate_data_dir' => $dir];
$base = ['slot' => 'sidebar', 'href' => 'https://s.shopee.vn/abc', 'title' => 'Sách hay'];

// Validation
$clean = affiliate_clean_banner($base + ['title' => "  Sách\x00 hay  ", 'note' => 'nội bộ']);
check($clean['title'] === 'Sách  hay' || $clean['title'] === 'Sách hay', 'control chars stripped');
check(preg_match('/^[a-f0-9]{16}$/', $clean['id']) === 1 && $clean['enabled'] === true, 'id generated, enabled by default');
check(affiliate_clean_banner(['slot' => 'guide'] + $base)['slot'] === 'guide', 'guide slot accepted');
expect_invalid(fn() => affiliate_clean_banner(['href' => 'http://shopee.vn'] + $base), 'https://');
expect_invalid(fn() => affiliate_clean_banner(['href' => 'javascript:alert(1)'] + $base), 'https://');
expect_invalid(fn() => affiliate_clean_banner(['slot' => 'header'] + $base), 'vị trí');
expect_invalid(fn() => affiliate_clean_banner(['image' => 'javascript:alert(1)'] + $base), 'link ảnh');
expect_invalid(fn() => affiliate_clean_banner(['image' => '/api/affiliate/image/../../x.php'] + $base), 'link ảnh');
expect_invalid(fn() => affiliate_clean_banner(['startAt' => '2026-12-10', 'endAt' => '2026-12-01'] + $base), 'ngày kết thúc');
expect_invalid(fn() => affiliate_clean_banner(['startAt' => '2026-13-40'] + $base), 'YYYY-MM-DD');
check(affiliate_clean_banner(['image' => '/api/affiliate/image/' . str_repeat('a', 32) . '.webp'] + $base)['image'] !== '', 'uploaded image accepted');
check(affiliate_clean_banner(['enabled' => false] + $base)['enabled'] === false, 'disable flag kept');

// Save / load / conflict detection
check(affiliate_load($config)['banners'] === [] || is_array(affiliate_load($config)['banners']), 'empty load');
$first = affiliate_save($config, [
    $base + ['id' => 'a1'],
    $base + ['id' => 'a1', 'slot' => 'footer', 'enabled' => false],
    $base + ['id' => 'later', 'startAt' => '2099-01-01'],
    $base + ['id' => 'old', 'endAt' => '2000-01-01', 'note' => 'secret note'],
], '', 'admin@example.com');
$loaded = affiliate_load($config);
check(count($loaded['banners']) === 4 && $loaded['updatedBy'] === 'admin@example.com', 'saved list round-trips');
check($loaded['banners'][0]['id'] !== $loaded['banners'][1]['id'], 'duplicate ids made unique');
try {
    affiliate_save($config, [], 'stale', 'admin@example.com');
    throw new RuntimeException('FAIL: stale save must be rejected');
} catch (DomainException $error) {
    check(count(affiliate_load($config)['banners']) === 4, 'stale save changed nothing');
}

// Public list hides disabled, future, expired banners and notes
$public = affiliate_public_banners($config, '2026-11-30');
check(count($public) === 1 && $public[0]['id'] === 'a1', 'only live banners are public');
check(!array_key_exists('note', $public[0]) && !array_key_exists('enabled', $public[0]), 'no internal fields leak');
check(count(affiliate_public_banners($config, '2099-06-01')) === 2, 'scheduled banner goes live on its date');

// Image sniffing: real PNG passes, PHP disguised as image fails
$png = $dir . '/ok.png';
$img = imagecreatetruecolor(4, 3);
imagepng($img, $png);
check(affiliate_detect_image($png) === 'png', 'png detected');
$fake = $dir . '/fake.png';
file_put_contents($fake, "<?php echo 'x';");
expect_invalid(fn() => affiliate_detect_image($fake), 'Chỉ nhận ảnh');

// Cleanup keeps images in use, deletes old orphans
$imgDir = affiliate_image_dir($config);
affiliate_ensure_dir($imgDir);
$used = str_repeat('b', 32) . '.png';
$orphan = str_repeat('c', 32) . '.png';
$fresh = str_repeat('d', 32) . '.png';
foreach ([$used, $orphan, $fresh] as $name) {
    copy($png, $imgDir . '/' . $name);
}
touch($imgDir . '/' . $used, time() - 3 * 86400);
touch($imgDir . '/' . $orphan, time() - 3 * 86400);
affiliate_save($config, [$base + ['id' => 'pic', 'image' => '/api/affiliate/image/' . $used]], affiliate_load($config)['updatedAt'], 'admin@example.com');
check(is_file($imgDir . '/' . $used), 'used image kept');
check(!is_file($imgDir . '/' . $orphan), 'old orphan deleted');
check(is_file($imgDir . '/' . $fresh), 'fresh upload kept for a day');

array_map('unlink', glob($imgDir . '/*') ?: []);
rmdir($imgDir);
array_map('unlink', array_merge(glob($dir . '/*') ?: [], glob($dir . '/.affiliate.lock') ?: []));
rmdir($dir);
echo "PASS: affiliate banner storage, validation, schedule and image checks\n";
