<?php

// The front door of Socket. This file is written so that an old PHP can still read it and say so.
if (PHP_VERSION_ID < 80300) {
    header('HTTP/1.1 503 Service Unavailable');
    header('Content-Type: text/html; charset=utf-8');
    echo '<!doctype html><meta name="viewport" content="width=device-width"><title>Socket</title><body style="font:16px/1.6 system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem">'
        .'<h1 style="font-size:1.4rem">Socket needs PHP 8.3 or newer</h1><p>This website runs PHP '.PHP_VERSION.'. In your hosting control panel, open <b>Select PHP Version</b> or <b>MultiPHP Manager</b>, choose 8.3 or newer for this website, and load this page again.</p>';
    exit;
}

define('LARAVEL_START', microtime(true));

// In the package the program lies beside this file. In the repository it is one folder up.
$root = is_dir(__DIR__.'/system/bootstrap') ? __DIR__.'/system' : dirname(__DIR__);

// PHP keeps the program that it has read, on some hosts for minutes after an update. Old and new parts would then work
// together that don't fit. So the note on what was unpacked is read from the disk too, and when it says something else, PHP
// reads everything again.
$about = $root.'/package.php';
$unpacked = is_file($about) ? (string) @file_get_contents($about) : '';
if ($unpacked !== '') {
    try {
        $known = (array) require $about;
    } catch (Throwable $error) {
        // It is being written at this moment. The next request looks again.
        $known = [];
    }
    foreach ($known as $said) {
        if (strpos($unpacked, "'".$said."'") === false) {
            @ini_set('opcache.enable', '0');
            function_exists('opcache_reset') && @opcache_reset();
            break;
        }
    }
}

require $root.'/vendor/autoload.php';

try {
    App\Socket\Install::boot($root, __DIR__);
} catch (App\Socket\NotWritable $error) {
    $error->show();
}

/** @var Illuminate\Foundation\Application $app */
$app = require $root.'/bootstrap/app.php';

$app->handleRequest(Illuminate\Http\Request::capture());
