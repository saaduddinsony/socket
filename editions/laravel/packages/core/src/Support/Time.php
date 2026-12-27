<?php

namespace Socket\Core\Support;

/** Moments are kept in UTC with six digits after the second, and written the way Postgres writes JSON. */
final class Time
{
    public static function now(): string
    {
        return (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d H:i:s.u');
    }

    public static function in(int $seconds): string
    {
        return (new \DateTimeImmutable("@".(time() + $seconds)))->format('Y-m-d H:i:s').'.000000';
    }

    /** MySQL has no endless time. These stand for it, and read as "infinity" again. */
    public const ALWAYS = '9999-12-31 23:59:59.999999';

    public const NEVER = '1000-01-01 00:00:00.000000';

    /** Text a person or an app wrote, as a moment in UTC. Null when it is not a date. */
    public static function parse(string $text, bool $zone = true): ?string
    {
        $text = trim($text);
        if (preg_match('/^([+-]?)infinity$/i', $text, $m)) {
            return $m[1] === '-' ? self::NEVER : self::ALWAYS;
        }
        if (preg_match('/^(now|today|yesterday|tomorrow)$/i', $text) !== 1
            && ! preg_match('/^\d{4,6}-\d{1,2}-\d{1,2}([T ]\d{1,2}(:?\d{2}(:?\d{2}([.,]\d+)?)?)?\s*(Z|UTC|GMT|[+-]\d{1,2}(:?\d{2})?)?)?$/i', $text)) {
            return null;
        }
        $text = preg_replace('/([.,]\d{6})\d+/', '$1', $text);
        if (preg_match('/^(\d+)-(\d+)-(\d+)/', $text, $m) && ! checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
            return null;
        }
        // 10:00+0 and 10:00+06 are fine for Postgres and not for PHP
        $text = preg_replace('/([+-])(\d{1,2})$/', '${1}${2}:00', preg_match('/[T ]\d/', $text) ? $text : $text.' 00:00');
        try {
            $moment = new \DateTimeImmutable($text, new \DateTimeZone('UTC'));
        } catch (\Exception) {
            return null;
        }
        if (! $zone) {
            return $moment->format('Y-m-d H:i:s.u');
        }

        return $moment->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d H:i:s.u');
    }

    /** 2026-01-02T03:04:05.5+00:00, from the database's own text */
    public static function json(?string $value, bool $zone = true): ?string
    {
        if ($value === null) {
            return null;
        }
        if ($value === self::ALWAYS || $value === self::NEVER) {
            return $value === self::ALWAYS ? 'infinity' : '-infinity';
        }
        if (str_ends_with($value, 'infinity')) {
            return $value;
        }
        // Postgres adds the zone, which is always UTC here
        $text = preg_replace('/\+00$/', '', str_replace(' ', 'T', $value));
        if (str_contains($text, '.')) {
            $text = rtrim(rtrim($text, '0'), '.');
        }

        return $zone ? $text.'+00:00' : $text;
    }

    /** As the Auth API writes it: 2026-01-02T03:04:05.123456Z */
    public static function zulu(?string $value): ?string
    {
        $text = self::json($value, false);

        return $text === null ? null : $text.'Z';
    }

    public static function unix(?string $value): ?int
    {
        return $value === null ? null : (new \DateTimeImmutable($value, new \DateTimeZone('UTC')))->getTimestamp();
    }
}
