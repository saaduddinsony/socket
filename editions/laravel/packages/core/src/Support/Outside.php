<?php

namespace Socket\Core\Support;

/**
 * Calls an address that a member of a project or a model chose. It goes only to the internet: a hosting
 * server has neighbours, and services of its own, that trust whoever comes from inside.
 */
final class Outside
{
    /** What PHP's own list of private and reserved addresses leaves out */
    private const ALSO_INSIDE = ['100.64.0.0/10', '192.0.0.0/24', '192.88.99.0/24', '198.18.0.0/15', '224.0.0.0/4', '64:ff9b::/96', '64:ff9b:1::/48', '2002::/16', '2001::/32', '::ffff:0:0/96', '::/96', 'fec0::/10', 'ff00::/8'];

    public static function open(string $address): bool
    {
        if (filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === false) {
            return false;
        }
        $raw = inet_pton($address);
        foreach (self::ALSO_INSIDE as $range) {
            [$start, $bits] = explode('/', $range);
            $start = inet_pton($start);
            if (strlen($start) !== strlen($raw)) {
                continue;
            }
            $whole = intdiv((int) $bits, 8);
            $mask = (0xFF << (8 - (int) $bits % 8)) & 0xFF;
            if (strncmp($raw, $start, $whole) === 0 && ((int) $bits % 8 === 0 || (ord($raw[$whole]) & $mask) === (ord($start[$whole]) & $mask))) {
                return false;
            }
        }

        return true;
    }

    /** Only a plain host and port, so that nobody reads the address another way than curl does */
    private const PLAIN = '#^https?://[a-z0-9._-]+(:\d{1,5})?([/?\#]|$)|^https?://\[[0-9a-f:.]+\](:\d{1,5})?([/?\#]|$)#iD';

    /** @var list<string> the places inside that whoever runs the server lets Socket reach, such as "keycloak:8080" */
    public static array $allowed = [];

    /** SOCKET_ALLOW_LOCAL_REQUESTS holds such places too, or 1 for all of them. A project may always reach itself. */
    private static function allowed(string $host, int $port, string $home): bool
    {
        $home = parse_url($home) ?: [];
        if (strtolower($home['host'] ?? '') === $host && ($home['port'] ?? (($home['scheme'] ?? '') === 'https' ? 443 : 80)) === $port) {
            return true;
        }

        return array_intersect(['1', $host, "{$host}:{$port}", "[{$host}]:{$port}"], self::places()) !== [];
    }

    /** Whether what is sent there could be read on the way, and whoever runs the server did not say that it may */
    public static function readable(string $url, string $home): bool
    {
        $at = parse_url(strtolower($url)) ?: [];

        return ($at['scheme'] ?? '') !== 'https' && ! in_array('http', self::places(), true) && ! self::allowed(trim($at['host'] ?? '', '[]'), $at['port'] ?? 80, $home);
    }

    /** @return list<string> the places inside that are open, or "1" among them for all */
    public static function places(): array
    {
        // The switch for all stands in the server's environment alone
        return [...preg_split('/[\s,]+/', strtolower((string) getenv('SOCKET_ALLOW_LOCAL_REQUESTS')), -1, PREG_SPLIT_NO_EMPTY), ...array_diff(self::$allowed, ['1'])];
    }

    /** @return array{0:string,1:string} the host and the address to connect to; the address is empty when any will do */
    private static function place(string $url, string $home): array
    {
        $parts = parse_url($url);
        $host = strtolower(trim($parts['host'] ?? '', '[]'));
        if ($host === '' || isset($parts['user']) || isset($parts['pass'])) {
            throw new \RuntimeException('This is not an address that can be called');
        }
        if (self::allowed($host, $parts['port'] ?? (strtolower($parts['scheme']) === 'https' ? 443 : 80), $home)) {
            return [$host, ''];
        }
        if (filter_var($host, FILTER_VALIDATE_IP) !== false) {
            $found = [$host];
        } elseif (! preg_match('/^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]*[a-z0-9_])?\.)+[a-z][a-z0-9-]*$/D', $host)) {
            // 127.1, 0x7f000001 and names without a dot mean something only inside
            throw new \RuntimeException("The host \"{$host}\" is not on the internet");
        } else {
            $found = gethostbynamel($host) ?: array_column(@dns_get_record($host, DNS_AAAA) ?: [], 'ipv6');
        }
        if ($found === []) {
            throw new \RuntimeException("The host \"{$host}\" was not found", 404);
        }
        foreach ($found as $address) {
            if (! self::open($address)) {
                throw new \RuntimeException("The host \"{$host}\" is not on the internet");
            }
        }

        return [$host, $found[0]];
    }

    /** Why this address cannot be called, for somebody who wants to save it. The call itself asks again. */
    public static function wrong(string $url, string $home): ?string
    {
        if (! preg_match(self::PLAIN, $url) || preg_match('/[\s\x00-\x1f]/', $url)) {
            return 'Only http and https addresses can be called';
        }
        try {
            self::place($url, $home);
        } catch (\RuntimeException $error) {
            // A name that is not there yet may be there later
            return $error->getCode() === 404 ? null : $error->getMessage().'. Whoever runs this server can allow a place inside with the command socket:allow.';
        }

        return null;
    }

    /**
     * Follows redirects of a GET by itself, because each of them may lead inside again. The name of a host is looked up
     * once, and the connection goes to the address that was checked, so a name that changes its meaning gains nothing.
     *
     * @param  string  $home  the project's own address, which it may call wherever that leads
     * @param  ?\Closure(string):void  $into  as for Net
     * @return array{status:int,headers:array<string,string>,body:string,error:?string,url:string,refused?:true}  refused when nothing was sent, and nothing will be next time
     */
    public static function request(string $method, string $url, array $headers = [], ?string $body = null, int $milliseconds = 30_000, int $most = 5_000_000, string $home = '', ?\Closure $into = null, bool $follow = true): array
    {
        $until = microtime(true) + $milliseconds / 1000;
        for ($hops = 0; ; $hops++) {
            if (! preg_match(self::PLAIN, $url) || preg_match('/[\s\x00-\x1f]/', $url)) {
                return ['status' => 0, 'headers' => [], 'body' => '', 'error' => 'Only http and https addresses can be called', 'url' => $url, 'refused' => true];
            }
            try {
                [$host, $address] = self::place($url, $home);
            } catch (\RuntimeException $error) {
                return ['status' => 0, 'headers' => [], 'body' => '', 'error' => $error->getMessage(), 'url' => $url] + ($error->getCode() === 404 ? [] : ['refused' => true]);
            }
            $answer = Net::request($method, $url, $headers, $body, max(1, (int) (($until - microtime(true)) * 1000)), $most, $address === '' ? null : [$host, $address], $into);
            $next = $answer['headers']['location'] ?? '';
            if ($answer['status'] < 300 || $answer['status'] > 399 || $next === '' || ! $follow || $hops === 5 || ! in_array(strtoupper($method), ['GET', 'HEAD'], true)) {
                return $answer + ['url' => $url];
            }
            $was = parse_url($url);
            $root = $was['scheme'].'://'.$was['host'].(isset($was['port']) ? ":{$was['port']}" : '');
            $url = match (true) {
                preg_match('#^[a-z][a-z0-9+.-]*:#i', $next) === 1 => $next,
                str_starts_with($next, '//') => $was['scheme'].':'.$next,
                str_starts_with($next, '/') => $root.$next,
                default => $root.rtrim(dirname(($was['path'] ?? '/').'x'), '/').'/'.$next,
            };
            $now = parse_url($url) ?: [];
            if ([strtolower($now['host'] ?? ''), $now['port'] ?? null, strtolower($now['scheme'] ?? '')] !== [strtolower($was['host']), $was['port'] ?? null, strtolower($was['scheme'])]) {
                // Keys are for the host they were given for
                $headers = array_filter($headers, fn ($name) => in_array(strtolower($name), ['accept', 'user-agent', 'accept-language'], true), ARRAY_FILTER_USE_KEY);
            }
        }
    }

    /** @return ?array<string,mixed> */
    public static function json(string $method, string $url, array $headers = [], ?string $body = null): ?array
    {
        $answer = self::request($method, $url, $headers + ['accept' => 'application/json', 'user-agent' => 'Socket'], $body, 10_000);
        $value = json_decode($answer['body'], true);

        return $answer['status'] >= 200 && $answer['status'] < 300 && is_array($value) ? $value : null;
    }
}
