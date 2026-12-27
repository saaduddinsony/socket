<?php

namespace Socket\Core\Realtime;

use Socket\Core\Caller;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Sql\Types;

/** The filter of a postgres_changes subscription, such as "room=eq.7,kind=in.(a,b)". */
final class Filter
{
    private const SIGNS = ['eq' => '=', 'neq' => '<>', 'lt' => '<', 'lte' => '<=', 'gt' => '>', 'gte' => '>=', 'like' => 'like', 'ilike' => 'ilike', 'match' => '~', 'imatch' => '~*', 'isdistinct' => 'is distinct from'];

    /** @return list<array{column:string,not:bool,op:string,values:list<string>}> */
    public static function read(string $text, array $table): array
    {
        $filters = [];
        $at = 0;
        $length = strlen($text);
        while ($at < $length) {
            if (! preg_match('/\G([^=,]+)=(not\.)?([a-z]+)\./A', $text, $m, 0, $at)) {
                throw new Fail(400, 'invalid_filter', 'Error parsing `filter` params');
            }
            $at += strlen($m[0]);
            [$column, $op] = [trim($m[1]), $m[3]];
            if (! isset($table['columns'][$column])) {
                throw new Fail(400, 'invalid_filter', "invalid column for filter {$column}");
            }
            $values = [];
            if ($op === 'in') {
                if (($text[$at] ?? '') !== '(') {
                    throw new Fail(400, 'invalid_filter', 'Error parsing `filter` params');
                }
                do {
                    $at++;
                    $values[] = self::value($text, $at, ',)');
                } while (($text[$at] ?? '') === ',');
                if (($text[$at] ?? '') !== ')') {
                    throw new Fail(400, 'invalid_filter', 'Error parsing `filter` params');
                }
                $at++;
            } else {
                // One filter alone may hold a comma, as older clients send it
                $rest = substr($text, $at);
                if (preg_match('/,[^=,]+=(not\.)?[a-z]+\./', $rest)) {
                    $values[] = self::value($text, $at, ',');
                } else {
                    $values[] = str_starts_with($rest, '"') ? self::value($text, $at, ',') : $rest;
                    $at = $length;
                }
            }
            if ($op !== 'in' && $op !== 'is' && ! isset(self::SIGNS[$op]) || ($op === 'is' && ! in_array($values[0], ['null', 'true', 'false', 'unknown'], true)) || count($values) > 100) {
                throw new Fail(400, 'invalid_filter', 'Error parsing `filter` params');
            }
            $filters[] = ['column' => $column, 'not' => $m[2] !== '', 'op' => $op, 'values' => $values];
            if ($at < $length && $text[$at] === ',') {
                $at++;
            } elseif ($at < $length) {
                throw new Fail(400, 'invalid_filter', 'Error parsing `filter` params');
            }
        }

        return $filters;
    }

    private static function value(string $text, int &$at, string $ends): string
    {
        if (($text[$at] ?? '') === '"') {
            $value = '';
            for ($at++; $at < strlen($text) && $text[$at] !== '"'; $at++) {
                if ($text[$at] === '\\') {
                    $at++;
                }
                $value .= $text[$at] ?? '';
            }
            $at++;

            return $value;
        }
        $size = strcspn($text, $ends, $at);
        $value = substr($text, $at, $size);
        $at += $size;

        return $value;
    }

    /** @param array<string,mixed> $record decoded JSON */
    public static function matches(Project $project, array $filters, array $table, array $record): bool
    {
        foreach ($filters as $filter) {
            $value = $record[$filter['column']] ?? null;
            $type = $table['columns'][$filter['column']]['type'];
            $text = $value === null ? null : (is_bool($value) ? ($value ? 'true' : 'false') : (is_scalar($value) ? (string) $value : json_encode($value)));
            $plain = in_array(Types::kind($type), ['int', 'text', 'uuid', 'bool', 'enum'], true);
            if ($text !== null && ($filter['op'] === 'eq' || $filter['op'] === 'in') && ($plain || in_array($text, $filter['values'], true))) {
                $ok = in_array($text, $filter['values'], true);
            } elseif ($text === null && ! in_array($filter['op'], ['is', 'isdistinct'], true)) {
                return false;
            } else {
                $ok = self::ask($project, $filter, $type, $text);
                if ($ok === null) {
                    return false;
                }
            }
            if ($ok === $filter['not']) {
                return false;
            }
        }

        return true;
    }

    /** What is not a plain comparison is left to the database, so that it decides as a query would */
    private static function ask(Project $project, array $filter, string $type, ?string $text): ?bool
    {
        $left = ($text === null ? 'null' : Literal::text($text)).'::'.$type;
        $right = fn (string $value) => $value === 'null' && $filter['op'] === 'isdistinct' ? "null::{$type}" : Literal::text($value).'::'.(in_array($filter['op'], ['like', 'ilike', 'match', 'imatch'], true) ? 'text' : $type);
        $sql = match ($filter['op']) {
            'is' => "({$left} is {$filter['values'][0]})",
            'in' => "({$left} in (".implode(', ', array_map($right, $filter['values'])).'))',
            default => "({$left} ".self::SIGNS[$filter['op']].' '.$right($filter['values'][0]).')',
        };
        try {
            return json_decode($project->engine()->cells(Caller::service(), "select {$sql} as ok", ['ok'])[0]['ok'] ?? 'null');
        } catch (\Socket\Core\Sql\SqlError|\Socket\Core\Db\DbError) {
            return null;
        }
    }
}
