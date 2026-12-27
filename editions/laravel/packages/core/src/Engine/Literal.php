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
}
