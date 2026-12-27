<?php

namespace Socket\Core\Support;

final class Json
{
    public const FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION | JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE;

    public static function encode(mixed $value): string
    {
        return json_encode($value, self::FLAGS);
    }

    /** Decodes with objects as arrays. An empty object is kept as an object, so it is written back as one. */
    public static function decode(string $text): mixed
    {
        return self::keep(json_decode($text, false, 512, JSON_BIGINT_AS_STRING | JSON_THROW_ON_ERROR));
    }

    private static function keep(mixed $value): mixed
    {
        if ($value instanceof \stdClass) {
            $list = get_object_vars($value);

            return $list === [] ? $value : new JsonObject(array_map(self::keep(...), $list));
        }

        return is_array($value) ? array_map(self::keep(...), $value) : $value;
    }

    /** Plain nested arrays, for settings where {} and [] mean the same */
    public static function arrays(?string $text, array $fallback = []): array
    {
        if ($text === null || $text === '') {
            return $fallback;
        }
        $value = json_decode($text, true);

        return is_array($value) ? $value : $fallback;
    }

    /** An array that is written as {} when it is empty */
    public static function object(array $value): array|\stdClass
    {
        return $value === [] ? new \stdClass : $value;
    }
}
