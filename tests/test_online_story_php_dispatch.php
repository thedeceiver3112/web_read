<?php
declare(strict_types=1);

// Exercise the real dispatcher without booting the HTTP router or database.
$source = file_get_contents(__DIR__ . '/../api/index.php');
if (!preg_match('~function online_story_fetch\(.*?\r?\n\}\r?\n~s', $source, $match)) {
    throw new RuntimeException('Dispatcher not found');
}
eval($match[0]);
$primary = ['success' => true, 'data' => [['source' => 's1']]];
$backupCalls = 0;
$backupError = null;
function online_story_provider(array $config): string { return 'truyenfull'; }
function online_story_fetch_truyenfull(...$args): array {
    global $primary;
    if ($primary instanceof Throwable) { throw $primary; }
    return $primary;
}
function online_story_fetch_xtruyen(...$args): array {
    global $backupCalls, $backupError;
    $backupCalls++;
    if ($backupError instanceof Throwable) { throw $backupError; }
    return ['success' => true, 'data' => [['source' => 'xtruyen']]];
}
function check(bool $value): void {
    if (!$value) { throw new RuntimeException('Dispatch assertion failed'); }
}
$params = ['q' => 'book', 'source' => 'all'];
$result = online_story_fetch([], 'search', $params, 'https://truyenfull.live');
check($result['data'][0]['source'] === 's1' && $backupCalls === 0);
foreach ([['success' => true, 'data' => []], new RuntimeException('upstream_unavailable'), new RuntimeException('upstream_http_403'), new RuntimeException('upstream_http_502'), new RuntimeException('upstream_blocked'), new RuntimeException('upstream_timeout')] as $primary) {
    $result = online_story_fetch([], 'search', $params, 'https://truyenfull.live');
    check($result['backup'] === true && $result['data'][0]['source'] === 'xtruyen');
}
check($backupCalls === 6);
$primary = ['success' => true, 'data' => []];
$backupError = new RuntimeException('upstream_unavailable');
$result = online_story_fetch([], 'search', $params, 'https://truyenfull.live');
check($result['success'] === true && $result['data'] === [] && $result['backup_unavailable'] === true);
$primary = new RuntimeException('upstream_unavailable');
try {
    online_story_fetch([], 'search', $params, 'https://truyenfull.live');
    throw new LogicException('Both failed searches must report an error');
} catch (RuntimeException $error) {
    check($error->getMessage() === 'upstream_unavailable');
}
$backupError = null;
$backupCalls = 6;
$primary = new RuntimeException('upstream_unavailable');
try {
    online_story_fetch([], 'chapter', ['story' => 'book', 'chapter' => '10', 'source' => 's1'], 'https://truyenfull.live');
    throw new LogicException('Chapter should not be silently swapped');
} catch (RuntimeException $error) {
    check($error->getMessage() === 'upstream_unavailable' && $backupCalls === 6);
}
$result = online_story_fetch([], 'search', ['q' => 'book', 'source' => 'xtruyen'], 'https://truyenfull.live');
check($backupCalls === 7 && $result['data'][0]['source'] === 'xtruyen');

// Exercise the HTTP parameter normalization before the cache and provider.
if (!preg_match('~function handle_online_story_proxy\(.*?\r?\n\}\r?\n~s', $source, $match)) {
    throw new RuntimeException('HTTP handler not found');
}
eval($match[0]);
function online_story_rate_allowed(): bool { return true; }
function online_story_identifier_valid(string $value): bool { return true; }
function online_story_cache_get(string $action, array $params): array { return $params; }
function json_response(int $status, array $payload): never {
    global $response;
    $response = [$status, $payload];
    throw new LogicException('response');
}
foreach ([null, '', '1', '2', '0', '2abc'] as $page) {
    $_GET = ['story' => 'kinh-tung-luyen-tap-sinh', 'source' => 'xtruyen'];
    if ($page !== null) $_GET['page'] = $page;
    try {
        handle_online_story_proxy([], '/api/online-story/story', 'GET');
    } catch (LogicException $e) {
        check($e->getMessage() === 'response');
    }
    if ($page === '0' || $page === '2abc') {
        check($response[0] === 400);
    } else {
        check($response === [200, ['story' => $_GET['story'], 'source' => 'xtruyen', 'page' => $page ?: '1']]);
    }
}
echo "PASS: PHP primary/backup dispatch, no network or database\n";
