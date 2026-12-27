<?php

namespace Socket\Core\Support;

final class Uuid
{
    public const NIL = '00000000-0000-0000-0000-000000000000';

    public static function v4(): string
    {
        $bytes = random_bytes(16);
        $bytes[6] = chr((ord($bytes[6]) & 0x0F) | 0x40);
        $bytes[8] = chr((ord($bytes[8]) & 0x3F) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
    }

    /** The UUID in its usual lower-case form, or null when the text is not one */
    public static function normal(mixed $value): ?string
    {
        if (! is_string($value) || ! preg_match('/^\{?([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})\}?$/Di', trim($value), $m)) {
            return null;
        }

        return strtolower("{$m[1]}-{$m[2]}-{$m[3]}-{$m[4]}-{$m[5]}");
    }
}
