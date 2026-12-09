<?php
declare(strict_types=1);

// Affiliate banner storage for the admin page. Data and uploaded images live
// outside public_html (default: /home/<cpanel>/web_read_data) so a deploy never
// overwrites them and an uploaded file can never be executed by the web server.

if (realpath((string)($_SERVER['SCRIPT_FILENAME'] ?? '')) === __FILE__) {
    http_response_code(404);
    exit;
}

const AFFILIATE_SLOTS = [
    'sidebar' => 'Cột phải trang chủ',
    'guide' => 'Dưới Mẹo (cột hướng dẫn)',
    'footer' => 'Cuối trang chủ',
    'rail' => 'Cột trái (chỉ màn hình rất rộng)',
];
const AFFILIATE_MAX_BANNERS = 100;
const AFFILIATE_MAX_IMAGE_BYTES = 3145728;
const AFFILIATE_MAX_IMAGE_SIDE = 6000;
const AFFILIATE_IMAGE_TYPES = ['image/jpeg' => 'jpg', 'image/png' => 'png', 'image/webp' => 'webp', 'image/gif' => 'gif'];
const AFFILIATE_IMAGE_PATTERN = '#^/api/affiliate/image/([a-f0-9]{32}\.(?:jpg|png|webp|gif))$#D';

function affiliate_data_dir(array $config): string
{
    $dir = trim((string)($config['affiliate_data_dir'] ?? ''));
    if ($dir === '') {
        $dir = dirname(__DIR__, 2) . '/web_read_data';
    }
    return rtrim($dir, '/\\');
}

function affiliate_store_path(array $config): string
{
    return affiliate_data_dir($config) . '/affiliate-banners.json';
}

function affiliate_image_dir(array $config): string
{
    return affiliate_data_dir($config) . '/affiliate-images';
}

function affiliate_ensure_dir(string $dir): void
{
    if (!is_dir($dir) && !@mkdir($dir, 0750, true) && !is_dir($dir)) {
        throw new RuntimeException('Không tạo được thư mục dữ liệu banner: ' . $dir);
    }
}

function affiliate_text($value, int $max): string
{
    $value = preg_replace('/[\x00-\x1F\x7F]+/u', ' ', trim((string)$value));
    $value = is_string($value) ? trim($value) : '';
    return function_exists('mb_substr') ? mb_substr($value, 0, $max, 'UTF-8') : substr($value, 0, $max);
}

function affiliate_https_url($value): string
{
    $value = trim((string)$value);
    if ($value === '' || strlen($value) > 2000 || !filter_var($value, FILTER_VALIDATE_URL)) {
        return '';
    }
    $parts = parse_url($value);
    if (!is_array($parts) || strtolower((string)($parts['scheme'] ?? '')) !== 'https' || empty($parts['host'])
        || isset($parts['user']) || isset($parts['pass'])) {
        return '';
    }
    return $value;
}

function affiliate_image_value($value): string
{
    $value = trim((string)$value);
    if ($value === '') {
        return '';
    }
    if (preg_match(AFFILIATE_IMAGE_PATTERN, $value)) {
        return $value;
    }
    return affiliate_https_url($value);
}

function affiliate_date($value): string
{
    $value = trim((string)$value);
    if ($value === '') {
        return '';
    }
    if (!preg_match('/^(\d{4})-(\d{2})-(\d{2})$/D', $value, $m) || !checkdate((int)$m[2], (int)$m[3], (int)$m[1])) {
        throw new InvalidArgumentException('Ngày phải có dạng YYYY-MM-DD');
    }
    return $value;
}

/** Normalize one banner from the admin form. Throws InvalidArgumentException with a user-facing message. */
function affiliate_clean_banner(array $item): array
{
    $title = affiliate_text($item['title'] ?? '', 120);
    $label = $title !== '' ? '“' . $title . '”' : 'chưa có tiêu đề';
    $id = strtolower((string)($item['id'] ?? ''));
    if (!preg_match('/^[a-z0-9]{1,32}$/D', $id)) {
        $id = bin2hex(random_bytes(8));
    }
    $slot = (string)($item['slot'] ?? '');
    if (!array_key_exists($slot, AFFILIATE_SLOTS)) {
        throw new InvalidArgumentException('Banner ' . $label . ': vị trí hiển thị không hợp lệ');
    }
    $href = affiliate_https_url($item['href'] ?? '');
    if ($href === '') {
        throw new InvalidArgumentException('Banner ' . $label . ': link phải bắt đầu bằng https://');
    }
    $rawImage = trim((string)($item['image'] ?? ''));
    $image = affiliate_image_value($rawImage);
    if ($rawImage !== '' && $image === '') {
        throw new InvalidArgumentException('Banner ' . $label . ': link ảnh phải là https:// hoặc ảnh đã tải lên');
    }
    $startAt = affiliate_date($item['startAt'] ?? '');
    $endAt = affiliate_date($item['endAt'] ?? '');
    if ($startAt !== '' && $endAt !== '' && $endAt < $startAt) {
        throw new InvalidArgumentException('Banner ' . $label . ': ngày kết thúc trước ngày bắt đầu');
    }
    return [
        'id' => $id,
        'slot' => $slot,
        'enabled' => !in_array($item['enabled'] ?? true, [false, 0, '0', 'false'], true),
        'title' => $title,
        'description' => affiliate_text($item['description'] ?? '', 300),
        'buttonText' => affiliate_text($item['buttonText'] ?? '', 40),
        'href' => $href,
        'image' => $image,
        'startAt' => $startAt,
        'endAt' => $endAt,
        'note' => affiliate_text($item['note'] ?? '', 200),
    ];
}

function affiliate_clean_list($list): array
{
    if (!is_array($list)) {
        throw new InvalidArgumentException('Danh sách banner không hợp lệ');
    }
    if (count($list) > AFFILIATE_MAX_BANNERS) {
        throw new InvalidArgumentException('Tối đa ' . AFFILIATE_MAX_BANNERS . ' banner');
    }
    $clean = [];
    $ids = [];
    foreach (array_values($list) as $item) {
        $banner = affiliate_clean_banner(is_array($item) ? $item : []);
        while (isset($ids[$banner['id']])) {
            $banner['id'] = bin2hex(random_bytes(8));
        }
        $ids[$banner['id']] = true;
        $clean[] = $banner;
    }
    return $clean;
}

/** @return array{banners: array, updatedAt: string, updatedBy: string} */
function affiliate_load(array $config): array
{
    $path = affiliate_store_path($config);
    if (!is_file($path)) {
        // First run: start from the static file that used to be edited by hand.
        $path = dirname(__DIR__) . '/affiliate-banners.json';
    }
    $data = is_file($path) ? json_decode((string)file_get_contents($path), true) : null;
    $banners = [];
    foreach ((is_array($data['banners'] ?? null) ? $data['banners'] : []) as $item) {
        try {
            $banners[] = affiliate_clean_banner(is_array($item) ? $item : []);
        } catch (InvalidArgumentException $error) {
            // Skip a malformed legacy entry rather than breaking the whole page.
        }
    }
    return [
        'banners' => $banners,
        'updatedAt' => (string)($data['updatedAt'] ?? ''),
        'updatedBy' => (string)($data['updatedBy'] ?? ''),
    ];
}

function affiliate_write_atomic(string $path, string $contents): void
{
    $tmp = $path . '.' . bin2hex(random_bytes(6)) . '.tmp';
    if (file_put_contents($tmp, $contents, LOCK_EX) === false || !@rename($tmp, $path)) {
        @unlink($tmp);
        throw new RuntimeException('Không ghi được file banner');
    }
    @chmod($path, 0640);
}

/** Save the full list. $baseUpdatedAt guards against two tabs overwriting each other. */
function affiliate_save(array $config, $list, string $baseUpdatedAt, string $email): array
{
    $banners = affiliate_clean_list($list);
    $dir = affiliate_data_dir($config);
    affiliate_ensure_dir($dir);
    $lock = fopen($dir . '/.affiliate.lock', 'c');
    if ($lock === false || !flock($lock, LOCK_EX)) {
        throw new RuntimeException('Không khóa được file banner');
    }
    try {
        $current = affiliate_load($config);
        if ($current['updatedAt'] !== $baseUpdatedAt) {
            throw new DomainException('Dữ liệu đã được sửa ở tab/máy khác. Tải lại trang rồi sửa lại nhé.');
        }
        $path = affiliate_store_path($config);
        if (is_file($path)) {
            @copy($path, $dir . '/affiliate-banners.prev.json');
        }
        $saved = ['banners' => $banners, 'updatedAt' => gmdate('Y-m-d\TH:i:s\Z') . '#' . bin2hex(random_bytes(3)), 'updatedBy' => $email];
        affiliate_write_atomic($path, (string)json_encode($saved, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT));
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
    affiliate_cleanup_images($config);
    return $saved;
}

/** Delete uploaded images no longer used by the current or previous version (after a day's grace). */
function affiliate_cleanup_images(array $config): void
{
    $dir = affiliate_image_dir($config);
    if (!is_dir($dir)) {
        return;
    }
    $used = [];
    foreach ([affiliate_store_path($config), affiliate_data_dir($config) . '/affiliate-banners.prev.json'] as $file) {
        $data = is_file($file) ? json_decode((string)file_get_contents($file), true) : null;
        foreach ((is_array($data['banners'] ?? null) ? $data['banners'] : []) as $banner) {
            if (preg_match(AFFILIATE_IMAGE_PATTERN, (string)($banner['image'] ?? ''), $m)) {
                $used[$m[1]] = true;
            }
        }
    }
    foreach (scandir($dir) ?: [] as $name) {
        $file = $dir . '/' . $name;
        if (preg_match('/^[a-f0-9]{32}\.(?:jpg|png|webp|gif)$/D', $name) && !isset($used[$name])
            && is_file($file) && filemtime($file) < time() - 86400) {
            @unlink($file);
        }
    }
}

/** Banners visible right now (Vietnam date), without internal notes. */
function affiliate_public_banners(array $config, ?string $today = null): array
{
    $today = $today ?? (new DateTimeImmutable('now', new DateTimeZone('Asia/Ho_Chi_Minh')))->format('Y-m-d');
    $out = [];
    foreach (affiliate_load($config)['banners'] as $banner) {
        if (!$banner['enabled'] || ($banner['startAt'] !== '' && $today < $banner['startAt'])
            || ($banner['endAt'] !== '' && $today > $banner['endAt'])) {
            continue;
        }
        $out[] = [
            'id' => $banner['id'],
            'slot' => $banner['slot'],
            'title' => $banner['title'],
            'description' => $banner['description'],
            'buttonText' => $banner['buttonText'],
            'href' => $banner['href'],
            'image' => $banner['image'],
        ];
    }
    return $out;
}

/** Validate an uploaded image by its bytes, store it under a random name and return its public URL. */
function affiliate_store_upload(array $config, array $file): string
{
    $error = (int)($file['error'] ?? UPLOAD_ERR_NO_FILE);
    if ($error === UPLOAD_ERR_INI_SIZE || $error === UPLOAD_ERR_FORM_SIZE) {
        throw new InvalidArgumentException('Ảnh quá lớn (tối đa 3 MB)');
    }
    if ($error !== UPLOAD_ERR_OK || !is_uploaded_file((string)($file['tmp_name'] ?? ''))) {
        throw new InvalidArgumentException('Chưa nhận được file ảnh');
    }
    $tmp = (string)$file['tmp_name'];
    $size = (int)filesize($tmp);
    if ($size <= 0 || $size > AFFILIATE_MAX_IMAGE_BYTES) {
        throw new InvalidArgumentException('Ảnh quá lớn (tối đa 3 MB)');
    }
    $ext = affiliate_detect_image($tmp);
    $dir = affiliate_image_dir($config);
    affiliate_ensure_dir($dir);
    $name = bin2hex(random_bytes(16)) . '.' . $ext;
    if (!move_uploaded_file($tmp, $dir . '/' . $name)) {
        throw new RuntimeException('Không lưu được ảnh');
    }
    @chmod($dir . '/' . $name, 0640);
    return '/api/affiliate/image/' . $name;
}

/** Return the extension for a real JPEG/PNG/WebP/GIF file, or throw. */
function affiliate_detect_image(string $path): string
{
    $mime = '';
    if (function_exists('finfo_open')) {
        $finfo = finfo_open(FILEINFO_MIME_TYPE);
        $mime = (string)finfo_file($finfo, $path);
        finfo_close($finfo);
    }
    $info = @getimagesize($path);
    if (!is_array($info) || !isset(AFFILIATE_IMAGE_TYPES[$info['mime'] ?? ''])
        || ($mime !== '' && $mime !== $info['mime'])) {
        throw new InvalidArgumentException('Chỉ nhận ảnh JPG, PNG, WebP hoặc GIF');
    }
    if ($info[0] < 1 || $info[1] < 1 || $info[0] > AFFILIATE_MAX_IMAGE_SIDE || $info[1] > AFFILIATE_MAX_IMAGE_SIDE) {
        throw new InvalidArgumentException('Kích thước ảnh không hợp lệ (tối đa 6000px mỗi chiều)');
    }
    return AFFILIATE_IMAGE_TYPES[$info['mime']];
}

function affiliate_send_image(array $config, string $name): void
{
    $file = affiliate_image_dir($config) . '/' . $name;
    if (!preg_match('/^[a-f0-9]{32}\.(jpg|png|webp|gif)$/D', $name, $m) || !is_file($file)) {
        http_response_code(404);
        header('Content-Type: text/plain; charset=utf-8');
        echo 'Not found';
        exit;
    }
    $types = array_flip(AFFILIATE_IMAGE_TYPES);
    header('Content-Type: ' . $types[$m[1]]);
    header('Content-Length: ' . filesize($file));
    header('Cache-Control: public, max-age=31536000, immutable');
    header("Content-Security-Policy: default-src 'none'; sandbox");
    header('Cross-Origin-Resource-Policy: same-origin');
    if (strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'HEAD') {
        readfile($file);
    }
    exit;
}

function require_affiliate_admin(array $config, array $session): void
{
    $email = strtolower(trim((string)($session['email'] ?? '')));
    if ($email === '' || !in_array($email, analytics_admin_emails($config), true)) {
        json_response(403, ['error' => 'Tài khoản này không có quyền quản lý banner']);
    }
}

/** Routes that anyone may call (the homepage reads banners and images). */
function handle_affiliate_public(array $config, string $path, string $method): void
{
    if ($path === '/api/affiliate/banners' && in_array($method, ['GET', 'HEAD'], true)) {
        header('Cache-Control: public, max-age=60');
        json_response(200, ['banners' => affiliate_public_banners($config)]);
    }
    if (in_array($method, ['GET', 'HEAD'], true) && preg_match(AFFILIATE_IMAGE_PATTERN, $path, $m)) {
        affiliate_send_image($config, $m[1]);
    }
}

/** Admin-only routes; the caller has already checked the Google session. */
function handle_affiliate_admin(array $config, array $session, string $path, string $method): void
{
    if (strpos($path, '/api/admin/affiliate/') !== 0) {
        return;
    }
    require_affiliate_admin($config, $session);
    if ($path === '/api/admin/affiliate/banners' && $method === 'GET') {
        json_response(200, ['ok' => true, 'slots' => AFFILIATE_SLOTS] + affiliate_load($config));
    }
    if ($path === '/api/admin/affiliate/banners' && $method === 'PUT') {
        require_csrf($session);
        $body = json_body();
        try {
            $saved = affiliate_save($config, $body['banners'] ?? null, (string)($body['baseUpdatedAt'] ?? ''), (string)$session['email']);
        } catch (DomainException $error) {
            json_response(409, ['error' => $error->getMessage()]);
        }
        json_response(200, ['ok' => true, 'slots' => AFFILIATE_SLOTS] + $saved);
    }
    if ($path === '/api/admin/affiliate/image' && $method === 'POST') {
        require_csrf($session);
        json_response(201, ['ok' => true, 'url' => affiliate_store_upload($config, is_array($_FILES['image'] ?? null) ? $_FILES['image'] : [])]);
    }
    json_response(404, ['error' => 'API không tồn tại']);
}
