<?php

namespace Socket\Core\Contract;

use Socket\Core\Caller;
use Socket\Core\Data\Rows as Writer;
use Socket\Core\Db\Db;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Rest\Reader;
use Socket\Core\Schema\Applier;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\Parser;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Json;
use Socket\Core\Support\JsonObject;
use Socket\Core\Support\Jwt;

/** Copies the rows of tables in and out, past row security. */
final class Rows
{
    public const PAGE = 5000;

    public function __construct(private Project $project) {}

    private static function refuse(string $message): Fail
    {
        return new Fail(400, 'bad_input', $message);
    }

    public function table(mixed $name): array
    {
        $parts = is_string($name) ? explode('.', $name) : [];
        if ($parts === [] || count($parts) > 2 || in_array('', $parts, true)) {
            throw self::refuse('Name the table as "table" or "schema.table"');
        }
        [$schema, $table] = count($parts) === 2 ? $parts : ['public', $parts[0]];
        if (Catalog::isReserved($schema)) {
            throw self::refuse("The rows API does not serve the schema \"{$schema}\"");
        }
        $found = $this->project->catalog()->find($schema, $table);
        if ($found === null || $found['kind'] === 'view') {
            throw self::refuse("There is no table {$schema}.{$table}");
        }

        return $found;
    }

    private static function cursor(mixed $value): string
    {
        return Jwt::pack(Json::encode($value));
    }

    private static function fromCursor(?string $text): mixed
    {
        if ($text === null || $text === '') {
            return null;
        }
        $value = json_decode(Jwt::unpack($text) ?? '', true, 16, JSON_BIGINT_AS_STRING);

        return $value ?? throw self::refuse('"after" is not a cursor this API gave out');
    }

    public static function size(?string $text, int $usual, int $most): int
    {
        if ($text === null || $text === '') {
            return $usual;
        }
        if (! preg_match('/^[1-9]\d{0,8}$/', $text)) {
            throw self::refuse('"limit" is a whole number above 0');
        }

        return min((int) $text, $most);
    }

    /** @return list<string> rows as JSON text */
    private function select(array $table, string $where, string $tail): array
    {
        $names = array_keys($table['columns']);
        $list = implode(', ', array_map(fn ($name) => 't.'.Db::quote($name), $names));
        $rows = $this->project->engine()->cells(Caller::service(), "select {$list} from ".Db::quote($table['schema']).'.'.Db::quote($table['name'])." as t {$where} {$tail}", $names);

        return array_map(Reader::object(...), $rows);
    }

    /** @return list<string> */
    public function some(array $table, int $most): array
    {
        $order = implode(', ', array_map(fn ($name) => 't.'.Db::quote($name), $table['pk']));

        return $this->select($table, '', ($order === '' ? '' : "order by {$order} ")."limit {$most}");
    }

    /** All rows of a table, page by page @return \Generator<list<string>> rows as JSON text */
    public function pages(array $table): \Generator
    {
        $key = $table['pk'];
        $order = implode(', ', array_map(fn ($name) => 't.'.Db::quote($name), $key));
        $where = '';
        $done = 0;
        do {
            $found = $this->select($table, $where, $key === [] ? ($this->project->db->mysql ? '' : 'order by t.ctid ').'limit 1000 offset '.$done : "order by {$order} limit 1000");
            if ($found !== []) {
                yield $found;
            }
            $done += count($found);
            if (count($found) === 1000 && $key !== []) {
                $where = 'where '.self::beyond($key, json_decode(end($found), true, 512, JSON_BIGINT_AS_STRING));
            }
        } while (count($found) === 1000);
    }

    /** (a, b) > (1, 2), written out */
    private static function beyond(array $key, array $last): string
    {
        $tests = [];
        foreach ($key as $index => $column) {
            $parts = array_map(fn ($i) => 't.'.Db::quote($key[$i]).' = '.Literal::text((string) $last[$key[$i]]), $index === 0 ? [] : range(0, $index - 1));
            $parts[] = 't.'.Db::quote($column).' > '.Literal::text((string) $last[$column]);
            $tests[] = '('.implode(' and ', $parts).')';
        }

        return implode(' or ', $tests);
    }

    /** @return string JSON */
    public function read(mixed $name, ?string $after, ?string $limit): string
    {
        $table = $this->table($name);
        $size = self::size($limit, 1000, self::PAGE);
        $cursor = self::fromCursor($after);
        $key = $table['pk'];
        if ($key === []) {
            if ($cursor !== null && (! is_int($cursor) || $cursor < 0)) {
                throw self::refuse('"after" is not a cursor for this table');
            }
            $found = $this->select($table, '', 'limit '.($size + 1).' offset '.($cursor ?? 0));
            $next = count($found) > $size ? self::cursor(($cursor ?? 0) + $size) : null;
        } else {
            $where = '';
            if ($cursor !== null) {
                if (! is_array($cursor) || count($cursor) !== count($key) || ! array_is_list($cursor)) {
                    throw self::refuse('"after" is not a cursor for this table');
                }
                $where = 'where '.self::beyond($key, array_combine($key, $cursor));
            }
            $found = $this->select($table, $where, 'order by '.implode(', ', array_map(fn ($column) => 't.'.Db::quote($column), $key)).' limit '.($size + 1));
            $next = null;
            if (count($found) > $size) {
                $last = json_decode($found[$size - 1], true, 512, JSON_BIGINT_AS_STRING);
                $next = self::cursor(array_map(fn ($column) => $last[$column], $key));
            }
        }

        return Reader::object([
            'table' => Json::encode("{$table['schema']}.{$table['name']}"), 'primary_key' => Json::encode($key),
            'rows' => '['.implode(',', array_slice($found, 0, $size)).']', 'next' => Json::encode($next),
        ]);
    }

    /** @param list<mixed> $rows @return list<array<string,mixed>> values as the engine takes them, see Engine::load() */
    private function ready(array $table, array $rows, bool $loose = false): array
    {
        $catalog = $this->project->catalog();
        $ready = [];
        foreach ($rows as $number => $row) {
            $row = $row instanceof JsonObject ? $row->fields : ($row instanceof \stdClass ? [] : throw self::refuse('Send the rows as { "table": "...", "rows": [ { ... } ] }'));
            $values = [];
            foreach ($row as $name => $value) {
                $column = $table['columns'][$name] ?? null;
                if ($column === null) {
                    throw self::refuse("{$table['schema']}.{$table['name']} has no column \"{$name}\"");
                }
                if ($column['generated'] !== null) {
                    if ($loose) {
                        continue;
                    }
                    throw self::refuse("\"{$name}\" is computed by the database and cannot be written");
                }
                try {
                    $values[$name] = $this->project->db->mysql ? Values::fromExact($value, $column['type'], $catalog->enumOf($column['type'])) : $value;
                } catch (SqlError $error) {
                    throw new SqlError("{$error->getMessage()} (row {$number} of {$table['schema']}.{$table['name']}, column \"{$name}\")", $error->sqlstate, $error->details, $error->hint, $error);
                }
            }
            $ready[] = $values;
        }

        return $ready;
    }

    /** Is what is there already left alone, or refused? */
    private static function skips(mixed $conflict): bool
    {
        if (! in_array($conflict ??= 'error', ['error', 'skip'], true)) {
            throw self::refuse('on_conflict is "error" or "skip"');
        }

        return $conflict === 'skip';
    }

    /** Rows of one table or of several, without waking the triggers that people wrote. See Quiet. */
    public function writeQuietly(mixed $parts, mixed $conflict): array
    {
        $skip = self::skips($conflict);
        $form = 'Send the rows as { "quiet": true, "parts": [ { "table": "...", "rows": [ { ... } ] } ] }';
        if (! is_array($parts) || $parts === []) {
            throw self::refuse($form);
        }
        $ready = [];
        $count = 0;
        foreach ($parts as $part) {
            $part = $part instanceof JsonObject ? $part->fields : (is_array($part) ? $part : throw self::refuse($form));
            $table = $this->table($part['table'] ?? null);
            $name = "{$table['schema']}.{$table['name']}";
            if (isset($ready[$name])) {
                throw self::refuse("{$name} is named twice. Send its rows together.");
            }
            $rows = $part['rows'] ?? null;
            if (! is_array($rows)) {
                throw self::refuse($form);
            }
            if (($count += count($rows)) > self::PAGE) {
                throw self::refuse('Send at most '.self::PAGE.' rows at a time');
            }
            $ready[$name] = ['table' => $table, 'rows' => array_map(fn ($row) => $row === [] ? throw self::refuse('A row that moves in names its columns') : $row, $this->ready($table, $rows))];
        }

        return (new Quiet($this->project))->write(array_values($ready), $skip);
    }

    public function write(mixed $name, mixed $rows, mixed $conflict): array
    {
        $table = $this->table($name);
        if (! is_array($rows)) {
            throw self::refuse('Send the rows as { "table": "...", "rows": [ { ... } ] }');
        }
        if (count($rows) > self::PAGE) {
            throw self::refuse('Send at most '.self::PAGE.' rows at a time');
        }
        $skip = self::skips($conflict);
        $written = $rows === [] ? 0 : $this->project->engine()->load($table, $this->ready($table, $rows), $skip);

        return ['table' => "{$table['schema']}.{$table['name']}", 'inserted' => $written, 'skipped' => count($rows) - $written];
    }

    /**
     * Builds the tables of a bundle and puts its rows in: all of it, or nothing.
     *
     * @param  list<array{schema:string,table:string}>  $publish
     * @param  array<string,string>  $seeds  rows by table, one JSON object a line
     */
    public function import(string $sql, bool $dry, array $publish, array $seeds, \Closure $buckets): void
    {
        $engine = $this->project->engine();
        foreach ($publish as $entry) {
            $sql .= "\nalter publication supabase_realtime add table ".Db::quote($entry['schema']).'.'.Db::quote($entry['table']).';';
        }
        $engine->build($sql, $dry, function () use ($seeds, $buckets, $engine) {
            $buckets();
            foreach ($seeds as $name => $text) {
                $table = $this->table($name);
                $rows = [];
                foreach (explode("\n", $text) as $number => $line) {
                    if (trim($line) === '') {
                        continue;
                    }
                    try {
                        $rows[] = Json::decodeExact($line);
                    } catch (\JsonException) {
                        throw self::refuse("seed/{$name}.ndjson, line ".($number + 1).': not a JSON object');
                    }
                }
                foreach (array_chunk($rows, 500) as $chunk) {
                    $engine->load($table, $this->ready($table, $chunk, true), false);
                }
            }
        });
    }
}
