<?php

namespace Socket\Core\Support;

final class Json
{
    public const FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION | JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE;

    private const MARK = "\0number:";

    private const MARK_IN_JSON = '\u0000number:';

    public static function encode(mixed $value): string
    {
        return json_encode($value, self::FLAGS);
    }

    /** Decodes with objects as arrays. An empty object is kept as an object, so it is written back as one. */
    public static function decode(string $text): mixed
    {
        return self::keep(json_decode($text, false, 512, JSON_BIGINT_AS_STRING | JSON_THROW_ON_ERROR));
    }

    /**
     * The same, and a number that PHP would write in another way stays as it came: it is marked as text
     * until plain() or exact() takes the mark away. A numeric can have more digits than PHP's numbers, and
     * the zero in 1.10 is part of it.
     */
    public static function decodeExact(string $text): mixed
    {
        if (preg_match('/[\d.]{16}|\.\d*0(?!\d)|\d[eE][+-]?\d/', $text)) {
            $text = preg_replace_callback('/"(?:[^"\\\\]|\\\\.)*+"(*SKIP)(*FAIL)|-?\d[\d.eE+-]*+/s', function (array $found) {
                $same = preg_match('/^-?\d{1,18}$/', $found[0]) || ! preg_match('/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/', $found[0])
                    || (is_finite((float) $found[0]) && json_encode((float) $found[0], self::FLAGS) === $found[0]);

                return $same ? $found[0] : '"'.self::MARK_IN_JSON.$found[0].'"';
            }, $text) ?? $text;
        }

        return self::decode($text);
    }

    /** A number that is written as text, as PHP's own or marked for exact() when that would round it */
    public static function number(string $text): mixed
    {
        $value = $text + 0;

        return ! preg_match('/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/', $text) || (is_finite((float) $value) && json_encode($value, self::FLAGS) === $text) ? $value : self::MARK.$text;
    }

    /** A value of decodeExact() without the mark */
    public static function plain(mixed $value): mixed
    {
        return is_string($value) && str_starts_with($value, self::MARK) ? substr($value, strlen(self::MARK)) : $value;
    }

    /** JSON with the marked numbers as the numbers that came */
    public static function exact(string $json): string
    {
        return str_contains($json, self::MARK_IN_JSON) ? preg_replace('/"'.preg_quote(self::MARK_IN_JSON, '/').'(-?\d[\d.eE+-]*)"/', '$1', $json) : $json;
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
