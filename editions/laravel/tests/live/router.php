<?php

// Stands in for Apache in the tests: files of public/ as they are, everything else through Laravel
$public = dirname(__DIR__, 2).'/public';
$path = urldecode((string) parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH));
$file = str_contains($path, "\0") ? false : realpath($public.$path);
if ($file !== false && is_file($file) && str_starts_with($file, realpath($public).'/') && ! str_ends_with($file, '.php') && ! str_starts_with(basename($file), '.')) {
    return false;
}
if ($path === '/look-in-tests') {
    // SQL of somebody who may only look. The dashboard gives them none, so the wall behind it is asked here
    require $public.'/../vendor/autoload.php';
    $app = require $public.'/../bootstrap/app.php';
    $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
    $project = app(App\Socket\Projects::class)->find('default');
    $reply = (new Socket\Core\Dashboard\Query($project, new Socket\Core\Dashboard\Who('x', '', 'x', Socket\Core\Dashboard\Who::READ_ONLY)))->run(json_decode(file_get_contents('php://input'), true)['query']);
    http_response_code($reply->status);
    echo $reply->body;

    return true;
}
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = '/index.php';
$_SERVER['SCRIPT_FILENAME'] = $public.'/index.php';
chdir($public);
require $public.'/index.php';
