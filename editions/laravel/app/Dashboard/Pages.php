<?php

namespace App\Dashboard;

use App\Socket\Address;
use App\Socket\Install;
use App\Socket\Package;
use Socket\Core\Contract\Api;
use Symfony\Component\HttpFoundation\Response;

/**
 * Socket's dashboard, built once as plain files. In them stands a mark where the address of this
 * install belongs. It is filled in when a file is first asked for, and the finished file is put
 * where the web server finds it by itself from then on.
 */
final class Pages
{
    private const MARK = '/__socket_base__';

    private const TYPES = ['js' => 'text/javascript; charset=utf-8', 'css' => 'text/css; charset=utf-8', 'json' => 'application/json', 'svg' => 'image/svg+xml', 'png' => 'image/png', 'jpg' => 'image/jpeg', 'webp' => 'image/webp', 'gif' => 'image/gif', 'ico' => 'image/x-icon', 'woff' => 'font/woff', 'woff2' => 'font/woff2', 'ttf' => 'font/ttf', 'wasm' => 'application/wasm', 'txt' => 'text/plain; charset=utf-8', 'webmanifest' => 'application/manifest+json', 'data' => 'application/octet-stream', 'tar' => 'application/octet-stream', 'gz' => 'application/octet-stream', 'mp4' => 'video/mp4', 'map' => 'application/json'];

    public function __construct(private Install $install) {}

    private function folder(): string
    {
        return $this->install->root.'/dashboard';
    }

    /** A file of the dashboard, or null when the address is no file */
    public function asset(string $path): ?Response
    {
        $path = rawurldecode($path);
        if (! preg_match('#^/[\w@.\-/\[\]()+~]+$#', $path) || preg_match('~/\.~', $path) || ! preg_match('/\.(\w+)$/', $path, $m) || ! isset(self::TYPES[$m[1]])) {
            return null;
        }
        $file = $this->folder().$path;
        if (! is_file($file)) {
            return str_starts_with($path, '/_next/') ? new Response('Not found', 404, ['Content-Type' => 'text/plain', 'Cache-Control' => 'no-store']) : null;
        }
        $body = (string) file_get_contents($file);
        if (in_array($m[1], ['js', 'css', 'json', 'webmanifest', 'svg'], true)) {
            $body = str_replace(self::MARK, Address::base(), $body);
        }
        $lasting = str_starts_with($path, '/_next/static/') || str_starts_with($path, '/monaco-editor/') || str_starts_with($path, '/pglite/');
        if ($lasting) {
            // The web server hands it out itself next time
            $target = $this->install->web.$path;
            if (is_dir(dirname($target)) || @mkdir(dirname($target), 0755, true)) {
                $temporary = $target.'.'.bin2hex(random_bytes(3));
                if (@file_put_contents($temporary, $body) === strlen($body)) {
                    @rename($temporary, $target);
                } else {
                    @unlink($temporary);
                }
            }
        }

        return new Response($body, 200, ['Content-Type' => self::TYPES[$m[1]], 'Cache-Control' => $lasting ? 'public, max-age=31536000, immutable' : 'public, max-age=3600', 'X-Content-Type-Options' => 'nosniff']);
    }

    /** Old addresses, and those that name no page of their own */
    public function redirect(string $path): ?string
    {
        static $rules;
        $rules ??= json_decode((string) @file_get_contents($this->folder().'/redirects.json'), true) ?: [];
        $path = $path === '/' ? $path : rtrim($path, '/');
        foreach ($rules as [$from, $to]) {
            if (preg_match("#{$from}#D", $path, $m)) {
                return rtrim(preg_replace_callback('/:(\w+)/', fn ($name) => $m[$name[1]] ?? '', $to), '/');
            }
        }

        return null;
    }

    public function isOpen(string $path): bool
    {
        return in_array(rtrim($path, '/'), ['/sign-in', '/sign-up', '/join', '/404', '/500', '/logout', '/error'], true);
    }

    public function page(string $path): Response
    {
        $name = $this->find($path);
        $status = $name === null ? 404 : 200;
        $file = $this->folder().'/'.($name ?? '404').'.html';
        if (! is_file($file)) {
            return new Response('<!doctype html><title>Socket</title><p>This package was made without the dashboard. The API works.</p>', 200, ['Content-Type' => 'text/html; charset=utf-8']);
        }
        $body = str_replace(self::MARK, Address::base(), (string) file_get_contents($file));
        $script = '<script src="'.Address::base().'/socket-dashboard.js?'.rawurlencode(Api::VERSION.'-'.Package::number()).'"></script>';
        $body = self::sendsInBody(preg_replace('/<head>/', '<head>'.str_replace('$', '\$', $script), $body, 1));

        return new Response($body, $status, ['Content-Type' => 'text/html; charset=utf-8', 'Cache-Control' => 'no-cache', 'X-Frame-Options' => 'DENY', 'Referrer-Policy' => 'same-origin', 'X-Content-Type-Options' => 'nosniff']);
    }

    /** A form without a method goes into the address when the browser sends it by itself, with all that was typed */
    public static function sendsInBody(string $html): string
    {
        return preg_replace('/<form(?=[\s>])(?![^>]*\smethod=)/i', '<form method="post"', $html);
    }

    /** The file whose name fits the address, where "[ref]" stands for any one part and "[[...path]]" for any number */
    private function find(string $path): ?string
    {
        static $pages;
        $pages ??= json_decode((string) @file_get_contents($this->folder().'/pages.json'), true) ?: [];
        $parts = $path === '/' ? ['index'] : array_map(rawurldecode(...), explode('/', trim($path, '/')));
        foreach ($pages as $page) {
            $wanted = explode('/', $page);
            if ($wanted === $parts) {
                return $page;
            }
            foreach ($wanted as $index => $part) {
                if (str_starts_with($part, '[[...')) {
                    return $page;
                }
                if (str_starts_with($part, '[...')) {
                    if (isset($parts[$index])) {
                        return $page;
                    }
                    break;
                }
                if (! isset($parts[$index]) || ($part !== $parts[$index] && ! preg_match('/^\[\w+\]$/', $part))) {
                    break;
                }
                if ($index === count($wanted) - 1 && count($parts) === count($wanted)) {
                    return $page;
                }
            }
        }

        return null;
    }
}
