<?php

// Stands in for Apache in front of a package: the dashboard's own files as they are, everything else through index.php
require_once __DIR__.'/releases.php';
$web = $_SERVER['DOCUMENT_ROOT'];
$path = (string) parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (preg_match('#^/(_next|monaco-editor|pglite)/#', $path) && is_file($web.$path)) {
    return false;
}
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = '/index.php';
$_SERVER['SCRIPT_FILENAME'] = $web.'/index.php';
chdir($web);
require $web.'/index.php';
