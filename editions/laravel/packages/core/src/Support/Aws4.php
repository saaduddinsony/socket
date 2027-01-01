<?php

namespace Socket\Core\Support;

/** The signature that S3 and what speaks like it asks for (AWS Signature Version 4). */
final class Aws4
{
    public const NOTHING = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    public static function key(string $secret, string $date, string $region, string $service): string
    {
        return hash_hmac('sha256', 'aws4_request', hash_hmac('sha256', $service, hash_hmac('sha256', $region, hash_hmac('sha256', $date, "AWS4{$secret}", true), true), true), true);
    }

    /** A path as it is signed, however it was written */
    public static function path(string $path): string
    {
        return implode('/', array_map(fn ($part) => rawurlencode(rawurldecode($part)), explode('/', $path === '' ? '/' : $path)));
    }

    public static function query(string $query): string
    {
        $pairs = [];
        foreach (explode('&', $query) as $part) {
            if ($part !== '') {
                $sides = explode('=', $part, 2);
                $name = rawurldecode($sides[0]);
                $name === 'X-Amz-Signature' || $pairs[] = [rawurlencode($name), rawurlencode(rawurldecode($sides[1] ?? ''))];
            }
        }
        usort($pairs, fn ($a, $b) => strcmp($a[0], $b[0]) ?: strcmp($a[1], $b[1]));

        return implode('&', array_map(fn ($pair) => "{$pair[0]}={$pair[1]}", $pairs));
    }

    /** @param array<string,string> $headers those that are signed, names in small letters */
    public static function request(string $method, string $path, string $query, array $headers, string $payload): string
    {
        ksort($headers, SORT_STRING);
        $lines = array_map(fn ($name, $value) => "{$name}:".preg_replace('/ +/', ' ', trim($value))."\n", array_keys($headers), $headers);

        return implode("\n", [$method, self::path($path), self::query($query), implode('', $lines), implode(';', array_keys($headers)), $payload]);
    }

    /** @param string $scope such as "20261228/eu-west-1/s3/aws4_request" */
    public static function signature(string $key, string $time, string $scope, string $request): string
    {
        return hash_hmac('sha256', "AWS4-HMAC-SHA256\n{$time}\n{$scope}\n".hash('sha256', $request), $key);
    }

    /**
     * The headers of a request to such a server
     *
     * @param  array<string,string>  $headers
     * @param  string  $payload  the SHA-256 of the body, or UNSIGNED-PAYLOAD
     * @return array<string,string>
     */
    public static function headers(string $method, string $url, array $headers, string $payload, string $id, string $secret, string $region): array
    {
        $at = parse_url($url);
        $time = gmdate('Ymd\THis\Z');
        $date = substr($time, 0, 8);
        $signed = ['host' => $at['host'].(isset($at['port']) ? ":{$at['port']}" : ''), 'x-amz-date' => $time, 'x-amz-content-sha256' => $payload] + array_filter(array_change_key_case($headers), fn ($name) => $name === 'content-type' || $name === 'content-md5' || str_starts_with($name, 'x-amz-'), ARRAY_FILTER_USE_KEY);
        ksort($signed, SORT_STRING);
        $scope = "{$date}/{$region}/s3/aws4_request";
        $signature = self::signature(self::key($secret, $date, $region, 's3'), $time, $scope, self::request($method, $at['path'] ?? '/', $at['query'] ?? '', $signed, $payload));

        return ['authorization' => "AWS4-HMAC-SHA256 Credential={$id}/{$scope}, SignedHeaders=".implode(';', array_keys($signed)).", Signature={$signature}"] + array_diff_key($signed, ['host' => 1]) + $headers;
    }
}
