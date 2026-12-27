<?php

// Stands in for Apache in the tests: files of public/ as they are, everything else through Laravel
$public = dirname(__DIR__, 2).'/public';
$path = urldecode((string) parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH));
$file = str_contains($path, "\0") ? false : realpath($public.$path);
if ($file !== false && is_file($file) && str_starts_with($file, realpath($public).'/') && ! str_ends_with($file, '.php') && ! str_starts_with(basename($file), '.')) {
    return false;
}
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = '/index.php';
$_SERVER['SCRIPT_FILENAME'] = $public.'/index.php';
chdir($public);
require $public.'/index.php';
