<?php

namespace Socket\Core\Db;

use PDOException;

/** Gives MySQL's errors the codes and words Postgres uses, because that is what apps check for. */
final class Errors
{
    public static function from(PDOException $error, Db $db): DbError
    {
        $native = $error->errorInfo[1] ?? $error->getCode();
        $text = $error->errorInfo[2] ?? $error->getMessage();
        if (! $db->mysql) {
            return self::postgres($error, (string) $text);
        }
        if ($native == 1139 || ($native >= 3684 && $native <= 3699) || $native == 3887) {
            return new DbError('invalid regular expression', '2201B', $text, native: $native, previous: $error);
        }
        [$state, $message, $details] = match ((int) $native) {
            1062, 1586 => self::duplicate($text),
            1451, 1217, 1834 => ['23503', self::foreign($text, 'update or delete on table violates foreign key constraint'), 'Key is still referenced from another table.'],
            1452, 1216 => ['23503', self::foreign($text, 'insert or update on table violates foreign key constraint'), 'Key is not present in the table it points at.'],
            1048 => ['23502', preg_match("/Column '(.+)' cannot be null/", $text, $m) ? "null value in column \"{$m[1]}\" violates not-null constraint" : $text, null],
            1364 => ['23502', preg_match("/Field '(.+)' doesn't have a default/", $text, $m) ? "null value in column \"{$m[1]}\" violates not-null constraint" : $text, null],
            3819, 4025 => ['23514', preg_match("/[Cc]heck constraint '(.+?)'|CONSTRAINT [`'\"](.+?)[`'\"] failed/", $text, $m) ? 'new row violates check constraint "'.self::short(($m[1] ?? '') ?: ($m[2] ?? '')).'"' : $text, null],
            1406 => ['22001', 'value too long for its column', $text],
            1264, 1690 => ['22003', 'numeric value out of range', $text],
            1365 => ['22012', 'division by zero', null],
            1292, 1366, 1411, 1525 => ['22007', 'invalid input syntax', $text],
            3140, 3141, 4038 => ['22P02', 'invalid input syntax for type json', $text],
            1213 => ['40P01', 'deadlock detected', null],
            1205 => ['40001', 'could not get a lock in time', null],
            1146 => ['42P01', $text, null],
            1054 => ['42703', $text, null],
            1064 => ['42601', 'The database did not accept the translated SQL', $text],
            1142, 1143, 1044, 1045 => ['42501', $text, null],
            1040, 1203, 1226 => ['53300', 'The database has no free connection', $text],
            2006, 2013 => ['08006', 'The database closed the connection', null],
            default => ['XX000', $text, null],
        };

        return new DbError($message, $state, $details, native: $native, previous: $error);
    }

    private static function duplicate(string $text): array
    {
        if (preg_match("/Duplicate entry '(.*)' for key '(.+?)'/s", $text, $m)) {
            $key = self::short(str_contains($m[2], '.') ? substr($m[2], strrpos($m[2], '.') + 1) : $m[2]);

            return ['23505', "duplicate key value violates unique constraint \"{$key}\"", "Key ({$key})=({$m[1]}) already exists."];
        }

        return ['23505', 'duplicate key value violates unique constraint', $text];
    }

    private static function foreign(string $text, string $words): string
    {
        return preg_match('/CONSTRAINT [`"](.+?)[`"]/', $text, $m) ? "{$words} \"".self::short($m[1]).'"' : $words;
    }

    /** Constraint names are kept unique in MySQL with a tail that nobody needs to see */
    private static function short(string $name): string
    {
        return preg_replace('/~[0-9a-f]{6}$/', '', $name);
    }

    private static function postgres(PDOException $error, string $text): DbError
    {
        $state = (string) ($error->errorInfo[0] ?? 'XX000');
        $message = preg_replace('/^(ERROR|FATAL|PANIC):\s+/', '', trim(explode("\n", $text)[0]));
        $details = preg_match('/^DETAIL:\s+(.*)$/m', $text, $m) ? $m[1] : null;
        $hint = preg_match('/^HINT:\s+(.*)$/m', $text, $m) ? $m[1] : null;

        return new DbError($message, $state === '' || $state === '00000' ? 'XX000' : $state, $details, $hint, $error->errorInfo[1] ?? 0, $error);
    }
}
