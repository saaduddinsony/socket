<?php

namespace App\Socket;

use Symfony\Component\HttpFoundation\IpUtils;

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

    // https://www.cloudflare.com/ips/
    private const CLOUDFLARE = [
        '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
        '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
        '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
    ];

    /**
     * The visitor's address, which limits count by. Behind Cloudflare all visitors would share one. A
     * proxy of the owner's own counts as one only when SOCKET_PROXY names it, since anybody can send a header.
     */
    public static function ip(): string
    {
        $from = $_SERVER['REMOTE_ADDR'] ?? '';
        $proxies = preg_split('/[\s,]+/', (string) (getenv('SOCKET_PROXY') ?: ($_SERVER['SOCKET_PROXY'] ?? '')), -1, PREG_SPLIT_NO_EMPTY);
        $said = match (true) {
            $from === '' => '',
            isset($_SERVER['HTTP_CF_CONNECTING_IP']) && IpUtils::checkIp($from, self::CLOUDFLARE) => $_SERVER['HTTP_CF_CONNECTING_IP'],
            $proxies !== [] && IpUtils::checkIp($from, $proxies) => self::before($proxies, $_SERVER['HTTP_X_FORWARDED_FOR'] ?? ''),
            default => '',
        };

        return filter_var(trim($said), FILTER_VALIDATE_IP) ?: $from;
    }

    /** The last address in the list that is not a proxy itself: what stands before it may be made up @param list<string> $proxies */
    private static function before(array $proxies, string $list): string
    {
        foreach (array_reverse(array_map(trim(...), explode(',', $list))) as $address) {
            if (! filter_var($address, FILTER_VALIDATE_IP)) {
                return '';
            }
            if (! IpUtils::checkIp($address, $proxies)) {
                return $address;
            }
        }

        return '';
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
