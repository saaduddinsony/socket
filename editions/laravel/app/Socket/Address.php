<?php

namespace App\Socket;

/** The address that was asked for, whichever way the web server handed it over. */
final class Address
{
    /** What stands before Socket's own addresses, such as "/socket", or '' */
    public static function base(): string
    {
        $script = str_replace('\\', '/', $_SERVER['SCRIPT_NAME'] ?? '/index.php');
        $base = rtrim(dirname($script), '/');

        return $base === '.' ? '' : $base;
    }

    /** The address after the base, as it was sent */
    public static function path(): string
    {
        $path = explode('?', $_SERVER['REQUEST_URI'] ?? '/', 2)[0];
        if (preg_match('#^https?://[^/]+(/.*)?$#i', $path, $m)) {
            $path = $m[1] ?? '/';
        }
        $base = self::base();
        if ($base !== '' && str_starts_with($path, $base)) {
            $path = substr($path, strlen($base));
        }
        // A host without rewriting still answers at index.php/rest/v1/...
        if (preg_match('#^/index\.php(/.*)?$#', $path, $m)) {
            $path = $m[1] ?? '/';
        }

        return $path === '' ? '/' : $path;
    }

    public static function secure(): bool
    {
        $forwarded = strtolower(trim(explode(',', $_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')[0]));

        return $forwarded === 'https' || (($_SERVER['HTTPS'] ?? '') !== '' && strtolower($_SERVER['HTTPS']) !== 'off') || (int) ($_SERVER['SERVER_PORT'] ?? 0) === 443;
    }

    /** The address as this visitor wrote it. Never used in mails: a visitor can write anything there. */
    public static function seen(): string
    {
        $host = $_SERVER['HTTP_HOST'] ?? $_SERVER['SERVER_NAME'] ?? 'localhost';
        if (! preg_match('/^[a-z0-9.-]+(:\d+)?$|^\[[0-9a-f:]+\](:\d+)?$/i', $host)) {
            $host = 'localhost';
        }

        return (self::secure() ? 'https' : 'http').'://'.strtolower($host).self::base();
    }

    /** @return array<string,string> in small letters */
    public static function headers(): array
    {
        $headers = [];
        foreach ($_SERVER as $name => $value) {
            if (str_starts_with($name, 'HTTP_') && is_string($value)) {
                $headers[strtolower(str_replace('_', '-', substr($name, 5)))] = $value;
            }
        }
        foreach (['CONTENT_TYPE' => 'content-type', 'CONTENT_LENGTH' => 'content-length', 'REDIRECT_HTTP_AUTHORIZATION' => 'authorization', 'REDIRECT_REDIRECT_HTTP_AUTHORIZATION' => 'authorization'] as $from => $to) {
            if (($headers[$to] ?? '') === '' && is_string($_SERVER[$from] ?? null) && $_SERVER[$from] !== '') {
                $headers[$to] = $_SERVER[$from];
            }
        }
        if (function_exists('getallheaders')) {
            foreach (getallheaders() ?: [] as $name => $value) {
                $headers[strtolower($name)] ??= $value;
            }
        }

        return $headers;
    }

    public static function ip(): string
    {
        return $_SERVER['REMOTE_ADDR'] ?? '';
    }

    public static function request(?string $path = null): \Socket\Core\Http\Request
    {
        $form = null;
        if (($_FILES !== [] || $_POST !== []) && str_starts_with(strtolower($_SERVER['CONTENT_TYPE'] ?? ''), 'multipart/form-data')) {
            // PHP was quicker. This happens where a host ignores Socket's settings for PHP.
            $files = [];
            foreach ($_FILES as $file) {
                if (is_string($file['tmp_name'])) {
                    $files[] = ['path' => $file['tmp_name'], 'type' => $file['type'], 'name' => $file['name'], 'size' => $file['size'], 'error' => $file['error']];
                }
            }
            $form = ['fields' => array_filter($_POST, is_string(...)), 'files' => $files];
        }

        return new \Socket\Core\Http\Request($_SERVER['REQUEST_METHOD'] ?? 'GET', $path ?? self::path(), $_SERVER['QUERY_STRING'] ?? '', self::headers(), fopen('php://input', 'rb') ?: '', self::ip(), $form);
    }
}
