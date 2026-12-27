<?php

namespace Socket\Core\Support;

/** Calls other servers, for sign-in providers and webhooks. */
final class Net
{
    /**
     * @param  array<string,string>  $headers
     * @return array{status:int,headers:array<string,string>,body:string,error:?string}
     */
    public static function request(string $method, string $url, array $headers = [], ?string $body = null, int $milliseconds = 10_000, int $most = 5_000_000): array
    {
        $failed = fn (string $why) => ['status' => 0, 'headers' => [], 'body' => '', 'error' => $why];
        if (! preg_match('#^https?://#i', $url) || preg_match('/[\s\x00-\x1f]/', $url)) {
            return $failed('Only http and https addresses can be called');
        }
        if (! function_exists('curl_init')) {
            return self::stream($method, $url, $headers, $body, $milliseconds, $most);
        }
        $handle = curl_init($url);
        $answer = '';
        $found = [];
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
            CURLOPT_WRITEFUNCTION => function ($handle, string $part) use (&$answer, $most) {
                $answer .= $part;

                return strlen($answer) > $most ? 0 : strlen($part);
            },
        ]);
        if ($body !== null) {
            curl_setopt($handle, CURLOPT_POSTFIELDS, $body);
        }
        if (strtoupper($method) === 'HEAD') {
            curl_setopt($handle, CURLOPT_NOBODY, true);
        }
        $done = curl_exec($handle);
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        $error = $done === false ? curl_error($handle) : null;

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
