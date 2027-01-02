<?php

namespace Socket\Core\Schema;

use Socket\Core\Db\Bytes;
use Socket\Core\Db\Db;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Support\Json;
use Socket\Core\Support\JsonObject;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * Moves values between JSON, Postgres's text form and what a MySQL column holds.
 *
 * MySQL turns "abc" into 0 when it is compared with a number. So every value is checked here
 * first, and one that does not fit its column is an error, as it is in Postgres.
 */
final class Values
{
    // ------------------------------------------------------------------ into the database

    /** A value from a JSON body, for a column. $enum holds the values an enum accepts. */
    public static function fromJson(mixed $value, string $type, ?array $enum = null): mixed
    {
        if ($value === null) {
            return null;
        }
        $kind = Types::kind($type);
        if ($kind === 'json') {
            return Json::encode($value);
        }
        if ($kind === 'array') {
            if (is_string($value)) {
                return self::fromText($value, $type, $enum);
            }
            if (! is_array($value)) {
                throw self::invalid($type, $value);
            }
            $element = Types::element($type);

            return Json::exact(Json::encode(array_map(fn ($item) => self::arrayItem($item, $element, $enum), $value)));
        }
        if ($kind === 'vector' && is_array($value)) {
            return self::vector($value, $type);
        }
        if (is_bool($value)) {
            return match ($kind) {
                'bool' => $value ? 1 : 0,
                'text' => $value ? 'true' : 'false',
                default => throw self::invalid($type, $value),
            };
        }
        if (is_array($value) || $value instanceof JsonObject || $value instanceof \stdClass) {
            if ($kind === 'text') {
                return Json::encode($value);
            }
            throw self::invalid($type, $value);
        }
        if (is_float($value)) {
            $value = Json::encode($value);
            if ($kind === 'int' && preg_match('/^(-?\d+)\.0+$/', $value, $m)) {
                $value = $m[1];
            }
        }

        return self::fromText((string) $value, $type, $enum);
    }

    /** The same for a value of Json::decodeExact() */
    public static function fromExact(mixed $value, string $type, ?array $enum = null): mixed
    {
        $kind = Types::kind($type);
        // 5.00 and 5e3 are whole numbers too, and the numbers of a vector are short ones
        $number = match ($kind === 'array' ? Types::kind(Types::element($type)) : $kind) {
            'int' => '/[.eE]/',
            'vector' => '/./',
            default => null,
        };
        $value = self::fromJson($kind === 'json' ? $value : self::unmarked($value, $number), $type, $enum);

        return $kind === 'json' && $value !== null ? Json::exact($value) : $value;
    }

    /** @param ?string $number which of the marked numbers go on as PHP's own */
    private static function unmarked(mixed $value, ?string $number): mixed
    {
        if (is_array($value)) {
            return array_map(fn ($one) => self::unmarked($one, $number), $value);
        }
        $plain = Json::plain($value);

        return $plain !== $value && $number !== null && preg_match($number, $plain) ? (float) $plain : $plain;
    }

    /** A value written as text, as in a filter of the address or a literal in SQL */
    public static function fromText(string $text, string $type, ?array $enum = null): mixed
    {
        if ($enum !== null && ! str_ends_with($type, '[]')) {
            if (! in_array($text, $enum, true)) {
                throw new SqlError("invalid input value for enum {$type}: \"{$text}\"", '22P02');
            }

            return $text;
        }
        switch (Types::kind($type)) {
            case 'int':
                $trimmed = trim($text);
                if (! preg_match('/^[+-]?\d+$/', $trimmed)) {
                    throw self::invalid($type, $text);
                }
                [$low, $high] = match (Types::base($type)) {
                    'smallint' => ['-32768', '32767'],
                    'integer' => ['-2147483648', '2147483647'],
                    default => ['-9223372036854775808', '9223372036854775807'],
                };
                if (self::outside($trimmed, $low, $high)) {
                    throw new SqlError("value \"{$trimmed}\" is out of range for type ".Types::base($type), '22003');
                }

                return (int) $trimmed;
            case 'num':
                $trimmed = trim($text);
                if (! preg_match('/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d{1,3})?$/', $trimmed)) {
                    throw self::invalid($type, $text);
                }

                return ltrim($trimmed, '+');
            case 'bool':
                $word = strtolower(trim($text));
                foreach (['true' => 1, 'yes' => 1, 'on' => 1, '1' => 1, 'false' => 0, 'no' => 0, 'off' => 0, '0' => 0] as $name => $value) {
                    if ($word === (string) $name || (strlen($word) > 0 && ctype_alpha((string) $name) && str_starts_with((string) $name, $word) && $word !== 'o')) {
                        return $value;
                    }
                }
                throw self::invalid($type, $text);
            case 'uuid':
                return Uuid::normal($text) ?? throw self::invalid($type, $text);
            case 'json':
                try {
                    Json::decode($text);
                } catch (\JsonException) {
                    throw new SqlError("invalid input syntax for type json", '22P02', "Token near \"".mb_substr($text, 0, 40).'" is invalid.');
                }

                return $text;
            case 'tstz':
            case 'ts':
                return Time::parse($text, Types::kind($type) === 'tstz') ?? throw self::invalid($type, $text, '22007');
            case 'date':
                $moment = Time::parse($text, false) ?? throw self::invalid($type, $text, '22007');

                return substr($moment, 0, 10);
            case 'time':
                if (! preg_match('/^([01]?\d|2[0-4]):[0-5]\d(:[0-5]\d(\.\d+)?)?/', trim($text), $m)) {
                    throw self::invalid($type, $text, '22007');
                }

                return $m[0];
            case 'array':
                $element = Types::element($type);
                $items = str_starts_with(ltrim($text), '[') ? json_decode($text, true) : self::parseArray($text);
                if (! is_array($items)) {
                    throw new SqlError("malformed array literal: \"{$text}\"", '22P02');
                }

                return Json::exact(Json::encode(array_map(fn ($item) => self::arrayItem($item, $element, $enum), $items)));
            case 'bytes':
                if (str_starts_with($text, '\\x')) {
                    $bytes = @hex2bin(substr($text, 2));

                    return new Bytes($bytes === false ? throw self::invalid($type, $text) : $bytes);
                }

                return new Bytes($text);
            case 'vector':
                $items = json_decode($text, true);

                return is_array($items) ? self::vector($items, $type) : throw self::invalid($type, $text);
            case 'text':
                $size = Types::size($type)[0] ?? null;
                if ($size !== null && mb_strlen($text) > $size) {
                    if (mb_strlen(rtrim($text, ' ')) > $size) {
                        throw new SqlError("value too long for type {$type}", '22001');
                    }
                    $text = mb_substr($text, 0, $size);
                }

                return $text;
            default:
                return $text;
        }
    }

    private static function arrayItem(mixed $item, string $type, ?array $enum): mixed
    {
        if ($item === null) {
            return null;
        }
        $kind = Types::kind($type);
        if ($kind === 'json') {
            return is_string($item) ? json_decode($item) : $item;
        }
        $value = self::fromJson($item, $type, $enum);

        return match ($kind) {
            'bool' => (bool) $value,
            'num' => is_string($value) && is_numeric($value) ? Json::number($value) : $value + 0,
            'tstz' => Time::json($value),
            'ts' => Time::json($value, false),
            default => $value instanceof Bytes ? '\\x'.bin2hex($value->value) : $value,
        };
    }

    private static function vector(array $items, string $type): string
    {
        foreach ($items as $item) {
            if (! is_int($item) && ! is_float($item)) {
                throw self::invalid($type, $items);
            }
        }
        $size = Types::size($type)[0] ?? null;
        if ($size !== null && count($items) !== $size) {
            throw new SqlError("expected {$size} dimensions, not ".count($items), '22000');
        }

        return Json::encode(array_values($items));
    }

    private static function outside(string $number, string $low, string $high): bool
    {
        $negative = str_starts_with($number, '-');
        $digits = ltrim(ltrim($number, '+-'), '0');
        $limit = ltrim($negative ? $low : $high, '-');

        return strlen($digits) > strlen($limit) || (strlen($digits) === strlen($limit) && strcmp($digits, $limit) > 0);
    }

    private static function invalid(string $type, mixed $value, string $state = '22P02'): SqlError
    {
        $text = is_string($value) ? $value : Json::encode($value);

        return new SqlError('invalid input syntax for type '.Types::base($type).': "'.mb_substr($text, 0, 200).'"', $state);
    }

    /** Postgres's own way to write a list: {a,"b c",NULL}. @return list<mixed>|null */
    public static function parseArray(string $text): ?array
    {
        $text = trim($text);
        if (! str_starts_with($text, '{') || ! str_ends_with($text, '}')) {
            return null;
        }
        $position = 0;

        return self::readArray($text, $position);
    }

    /** A list as Postgres writes it: {a,"b c",NULL} */
    public static function arrayText(array $items): string
    {
        return '{'.implode(',', array_map(function (mixed $item): string {
            return match (true) {
                $item === null => 'NULL',
                is_bool($item) => $item ? 't' : 'f',
                is_int($item) => (string) $item,
                is_array($item) => self::arrayText($item),
                default => '"'.addcslashes(is_string($item) ? $item : Json::encode($item), '"\\').'"',
            };
        }, $items)).'}';
    }

    private static function readArray(string $text, int &$i): ?array
    {
        $items = [];
        $i++;
        $n = strlen($text);
        while ($i < $n) {
            while ($i < $n && ctype_space($text[$i])) {
                $i++;
            }
            $c = $text[$i] ?? '';
            if ($c === '}') {
                $i++;

                return $items;
            }
            if ($c === ',') {
                $i++;

                continue;
            }
            if ($c === '{') {
                $items[] = self::readArray($text, $i);

                continue;
            }
            if ($c === '"') {
                $value = '';
                for ($i++; $i < $n && $text[$i] !== '"'; $i++) {
                    if ($text[$i] === '\\') {
                        $i++;
                    }
                    $value .= $text[$i] ?? '';
                }
                $i++;
                $items[] = $value;

                continue;
            }
            $end = $i + strcspn($text, ',}', $i);
            $word = trim(substr($text, $i, $end - $i));
            $items[] = strcasecmp($word, 'null') === 0 ? null : $word;
            $i = $end;
        }

        return null;
    }

    // ------------------------------------------------------------------ out of the database

    /** A value of a column as JSON text, exactly as the Data API of Postgres writes it */
    public static function toJson(mixed $value, string $type): string
    {
        if ($value === null) {
            return 'null';
        }
        switch (Types::kind($type)) {
            case 'int':
                return (string) $value;
            case 'num':
                if (is_float($value)) {
                    return is_finite($value) ? self::float($value) : 'null';
                }
                $text = (string) $value;
                // A number without a fixed scale is kept with room to spare
                if (str_contains($text, '.') && Types::size($type) === []) {
                    $text = rtrim(rtrim($text, '0'), '.');
                }

                return $text === '' || $text === '-0' ? '0' : $text;
            case 'bool':
                return $value === true || $value === 1 || $value === '1' || $value === 't' ? 'true' : 'false';
            case 'json':
            case 'array':
                return (string) $value;
            case 'tstz':
                return '"'.Time::json((string) $value).'"';
            case 'ts':
                return '"'.Time::json((string) $value, false).'"';
            case 'time':
                $text = (string) $value;

                return '"'.(str_contains($text, '.') ? rtrim(rtrim($text, '0'), '.') : $text).'"';
            case 'bytes':
                return Json::encode('\\x'.bin2hex(is_resource($value) ? stream_get_contents($value) : (string) $value));
            default:
                return Json::encode((string) $value);
        }
    }

    private static function float(float $value): string
    {
        return floor($value) === $value && abs($value) < 1e15 ? sprintf('%.0f', $value) : Json::encode($value);
    }

    /** A value of a column as plain PHP */
    public static function toPhp(mixed $value, string $type): mixed
    {
        return $value === null ? null : json_decode(self::toJson($value, $type), true, 512, JSON_BIGINT_AS_STRING);
    }

    /** The database's value again, from JSON this class wrote */
    public static function toText(mixed $value, string $type): ?string
    {
        if ($value === null) {
            return null;
        }
        $json = self::toJson($value, $type);

        return str_starts_with($json, '"') ? json_decode($json) : $json;
    }

    // ------------------------------------------------------------------ MySQL columns

    /**
     * The MySQL column type for a Postgres type.
     *
     * @param  bool  $indexed  the column is part of a key, which MySQL allows only for short text
     */
    public static function mysqlType(string $type, bool $indexed, Db $db, bool $enum = false): string
    {
        $size = Types::size($type);
        $text = "character set utf8mb4 collate {$db->collation}";
        if ($enum && ! str_ends_with($type, '[]')) {
            return "varchar(191) {$text}";
        }

        return match (Types::kind($type)) {
            'int' => match (Types::base($type)) {
                'smallint' => 'smallint', 'integer' => 'int', default => 'bigint'
            },
            'num' => match (Types::base($type)) {
                'real' => 'double',
                'double precision' => 'double',
                default => $size === [] ? 'decimal(54,18)' : 'decimal('.min(65, $size[0]).','.min(30, $size[1] ?? 0).')',
            },
            'bool' => 'tinyint(1)',
            'uuid' => 'char(36) character set ascii collate ascii_bin',
            'json', 'array' => 'json',
            // MySQL takes much longer to read a list of numbers as JSON than as text
            'vector' => "longtext {$text}",
            'date' => 'date',
            'time' => 'time(6)',
            'ts', 'tstz' => 'datetime(6)',
            'bytes' => $indexed ? 'varbinary(255)' : 'longblob',
            'interval' => "varchar(100) {$text}",
            'text' => match (true) {
                Types::base($type) === 'citext' => $indexed ? 'varchar(255) character set utf8mb4 collate utf8mb4_unicode_ci' : 'longtext character set utf8mb4 collate utf8mb4_unicode_ci',
                $size !== [] && $size[0] <= 768 => "varchar({$size[0]}) {$text}",
                $indexed => "varchar(255) {$text}",
                default => "longtext {$text}",
            },
            default => $indexed ? "varchar(255) {$text}" : "longtext {$text}",
        };
    }
}
