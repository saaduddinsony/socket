<?php

namespace Socket\Core\Engine;

use Socket\Core\Fail;

/** Values written into Postgres SQL. The connection always has standard strings, so only quotes matter. */
final class Literal
{
    public static function text(string $value): string
    {
        if (str_contains($value, "\0") || ! mb_check_encoding($value, 'UTF-8')) {
            throw new Fail(400, '22021', 'invalid byte sequence for encoding "UTF8"');
        }

        return "'".str_replace("'", "''", $value)."'";
    }

    public static function value(mixed $value): string
    {
        return match (true) {
            $value === null => 'null',
            is_bool($value) => $value ? 'true' : 'false',
            is_int($value) => $value < 0 ? "({$value})" : (string) $value,
            is_float($value) => is_finite($value) ? self::text(json_encode($value)).'::double precision' : throw new Fail(400, '22P02', 'Not a number the database can hold'),
            is_array($value) || is_object($value) => self::text((string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)).'::jsonb',
            default => self::text((string) $value),
        };
    }

    /** Puts values in the place of $1, $2 and so on. What stands inside quotes and comments is left alone. */
    public static function fill(string $sql, array $values): string
    {
        $values = array_values($values);

        return preg_replace_callback('/\'(?:[^\']|\'\')*\'|"(?:[^"]|"")*"|--[^\n]*|\/\*.*?\*\/|(\$[A-Za-z_]*\$).*?\1|\$(\d+)/s', function (array $m) use ($values) {
            if (($m[2] ?? '') === '') {
                return $m[0];
            }
            $index = (int) $m[2] - 1;
            if (! array_key_exists($index, $values)) {
                throw new Fail(400, '42P02', "there is no parameter \${$m[2]}");
            }

            return self::value($values[$index]);
        }, $sql) ?? throw new Fail(400, '42601', 'The query could not be read');
    }
}
