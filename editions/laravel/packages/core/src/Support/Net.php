<?php

namespace Socket\Core\Support;

/** Calls other servers, for sign-in providers and webhooks. */
final class Net
{
    /** What to do about once a second while an answer is waited for, such as telling a browser that work goes on */
    public static ?\Closure $meanwhile = null;

    /**
     * @param  array<string,string>  $headers
     * @param  ?array{0:string,1:string}  $at  the host, and the only address that it may be found at
     * @param  ?\Closure(string):void  $into  takes what a good answer holds, piece by piece, in place of the body. What it throws comes out here.
     * @return array{status:int,headers:array<string,string>,body:string,error:?string}
     */
    public static function request(string $method, string $url, array $headers = [], ?string $body = null, int $milliseconds = 10_000, int $most = 5_000_000, ?array $at = null, ?\Closure $into = null): array
    {
        $failed = fn (string $why) => ['status' => 0, 'headers' => [], 'body' => '', 'error' => $why];
        if (! preg_match('#^https?://#i', $url) || preg_match('/[\s\x00-\x1f]/', $url)) {
            return $failed('Only http and https addresses can be called');
        }
        if (! function_exists('curl_init')) {
            if ($at !== null || $into !== null) {
                return $failed('This needs the curl extension of PHP');
            }

            return self::stream($method, $url, $headers, $body, $milliseconds, $most);
        }
        $handle = curl_init($url);
        $answer = '';
        $found = [];
        $thrown = null;
        curl_setopt_array($handle, [
            CURLOPT_CUSTOMREQUEST => strtoupper($method),
            CURLOPT_HTTPHEADER => array_map(fn ($name, $value) => str_replace(["\r", "\n"], '', "{$name}: {$value}"), array_keys($headers), $headers),
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT_MS => min(5000, $milliseconds),
            CURLOPT_TIMEOUT_MS => $milliseconds,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_HEADERFUNCTION => function ($handle, string $line) use (&$found) {
                $sides = explode(':', $line, 2);
                if (count($sides) === 2) {
                    $found[strtolower(trim($sides[0]))] = trim($sides[1]);
                }

                return strlen($line);
            },
            CURLOPT_WRITEFUNCTION => function ($handle, string $part) use (&$answer, $most, $into, &$thrown) {
                if ($into !== null && intdiv((int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE), 100) === 2) {
                    try {
                        $into($part);
                    } catch (\Throwable $error) {
                        $thrown = $error;

                        return 0;
                    }

                    return strlen($part);
                }
                $answer .= $part;

                return strlen($answer) > $most ? 0 : strlen($part);
            },
        ]);
        if ($into !== null) {
            // A large file may take long, as long as it goes on
            curl_setopt($handle, CURLOPT_LOW_SPEED_LIMIT, 100);
            curl_setopt($handle, CURLOPT_LOW_SPEED_TIME, 60);
        }
        if (self::$meanwhile !== null) {
            curl_setopt($handle, CURLOPT_NOPROGRESS, false);
            curl_setopt($handle, CURLOPT_XFERINFOFUNCTION, function () {
                (self::$meanwhile)();

                return 0;
            });
        }
        if ($at !== null) {
            $port = parse_url($url, PHP_URL_PORT) ?? (stripos($url, 'https') === 0 ? 443 : 80);
            filter_var($at[0], FILTER_VALIDATE_IP) === false && curl_setopt($handle, CURLOPT_RESOLVE, ["{$at[0]}:{$port}:".(str_contains($at[1], ':') ? "[{$at[1]}]" : $at[1])]);
            // A proxy would look the name up again
            curl_setopt($handle, CURLOPT_PROXY, '');
        }
        if ($body !== null) {
            curl_setopt($handle, CURLOPT_POSTFIELDS, $body);
        }
        if (strtoupper($method) === 'HEAD') {
            curl_setopt($handle, CURLOPT_NOBODY, true);
        }
        $done = curl_exec($handle);
        if ($thrown !== null) {
            throw $thrown;
        }
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        $error = $done === false ? curl_error($handle) : null;
        if ($at !== null && $error === null && inet_pton((string) curl_getinfo($handle, CURLINFO_PRIMARY_IP)) !== inet_pton($at[1])) {
            return $failed('The address led somewhere else');
        }

        return ['status' => $error === null ? $status : 0, 'headers' => $found, 'body' => $answer, 'error' => $error];
    }

    private static function stream(string $method, string $url, array $headers, ?string $body, int $milliseconds, int $most): array
    {
        $context = stream_context_create(['http' => [
            'method' => strtoupper($method), 'header' => implode("\r\n", array_map(fn ($name, $value) => str_replace(["\r", "\n"], '', "{$name}: {$value}"), array_keys($headers), $headers)),
            'content' => $body ?? '', 'timeout' => $milliseconds / 1000, 'ignore_errors' => true, 'follow_location' => 0,
        ]]);
        $stream = @fopen($url, 'rb', false, $context);
        if ($stream === false) {
            return ['status' => 0, 'headers' => [], 'body' => '', 'error' => 'The address could not be reached'];
        }
        $answer = (string) stream_get_contents($stream, $most);
        $found = [];
        $status = 0;
        foreach (stream_get_meta_data($stream)['wrapper_data'] ?? [] as $line) {
            if (preg_match('#^HTTP/\S+ (\d+)#', $line, $m)) {
                $status = (int) $m[1];
            } elseif (str_contains($line, ':')) {
                [$name, $value] = explode(':', $line, 2);
                $found[strtolower(trim($name))] = trim($value);
            }
        }

        return ['status' => $status, 'headers' => $found, 'body' => $answer, 'error' => null];
    }

    /** @return ?array<string,mixed> */
    public static function json(string $method, string $url, array $headers = [], ?string $body = null): ?array
    {
        $answer = self::request($method, $url, $headers + ['accept' => 'application/json', 'user-agent' => 'Socket'], $body);
        $value = json_decode($answer['body'], true);

        return $answer['status'] >= 200 && $answer['status'] < 300 && is_array($value) ? $value : null;
    }
}
