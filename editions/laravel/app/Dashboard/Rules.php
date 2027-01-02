<?php

namespace App\Dashboard;

use Socket\Core\Dashboard\Who;

/**
 * Which role an address of the dashboard needs. An address without a line is for the owners only,
 * so nothing opens by being forgotten.
 */
final class Rules
{
    /** Addresses that only this edition has, or answers without a role of its own */
    private const HERE = [
        ['/api/get-utc-time', 'any', 'O'],
        ['/api/incident-status', 'any', 'O'],
        ['/api/incident-banner', 'any', 'O'],
        ['/api/self-hosted/sign-out', 'any', 'any'],
        ['/api/platform/projects/[ref]/config/storage-location', 'D', 'A'],
        ['/api/self-hosted/cron', 'O', 'O'],
        ['/api/self-hosted/company-sign-in', 'O', 'O'],
        ['/api/self-hosted/company-sign-in/test', 'O', 'O'],
    ];

    private const ROLES = ['any' => Who::READ_ONLY, 'R' => Who::READ_ONLY, 'D' => Who::DEVELOPER, 'A' => Who::ADMINISTRATOR, 'O' => Who::OWNER];

    /** The lowest role for this request. @param string $path as it was asked for, without the query */
    public static function role(string $method, string $path): int
    {
        if (! self::isPlain($path)) {
            return Who::OWNER;
        }
        $path = rtrim($path, '/');
        $reads = in_array($method, ['GET', 'HEAD', 'OPTIONS'], true);
        foreach ([...self::HERE, ...require __DIR__.'/access-rules.php'] as [$address, $read, $change]) {
            [$only, $address] = str_contains($address, ' ') ? explode(' ', $address) : [null, $address];
            if (($only === null || $only === $method) && preg_match(self::pattern($address), $path)) {
                return self::ROLES[$reads ? $read : $change];
            }
        }

        return Who::OWNER;
    }

    private static function pattern(string $address): string
    {
        return '#^'.implode('/', array_map(fn ($part) => match ($part) {
            '[...]' => '.+', '[x]', '[ref]', '[slug]', '[branch]' => '[^/]+', default => preg_quote($part, '#')
        }, explode('/', $address))).'$#D';
    }

    /** Whether it is written the one way that the list reads it */
    private static function isPlain(string $path): bool
    {
        return ! preg_match('#//|\\\\|(^|/)\.\.?(/|$)|%(?![0-9a-f]{2})|%(2[def]|3[0-9]|4[1-9a-f]|5[0-9acf]|6[1-9a-f]|7[0-9ae])|[\x00-\x20]#i', $path);
    }
}
