<?php

namespace Socket\Core\Engine;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Dump;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Support\Json;
use Socket\Core\Support\Seal;

/** Postgres itself runs everything. Who is asking goes along as settings, and the policies look at them. */
final class PostgresEngine implements Engine
{
    /** How deep in calls as somebody we are, and as whom */
    private ?Caller $now = null;

    private bool $keyed = false;

    public function __construct(private Project $project) {}

    /** Runs the work with the settings of a caller, and takes them away again */
    public function as(Caller $caller, \Closure $work): mixed
    {
        $before = $this->now;

        return $this->project->db->transaction(function () use ($caller, $work, $before) {
            $this->become($caller, $before);
            try {
                $result = $work();
            } catch (\Throwable $error) {
                // Going back takes the settings with it
                $this->now = $before;
                throw $error;
            }
            $this->become($before, $caller);

            return $result;
        });
    }

    private function become(?Caller $caller, ?Caller $from): void
    {
        $settings = $this->settings($caller);
        foreach ($this->settings($from) as $name => $value) {
            $settings += [$name => ''];
        }
        if (! $this->keyed) {
            $this->project->db->raw("select set_config('socket.vault', ".Literal::text(self::vaultKey($this->project)).', false)');
            $this->keyed = true;
        }
        $this->project->db->raw('select '.implode(', ', array_map(fn ($name, $value) => 'set_config('.Literal::text($name).', '.Literal::text($value).', true)', array_keys($settings), $settings)));
        $this->now = $caller;
        if ($caller !== null) {
            foreach ($caller->live as $name => $value) {
                $this->project->db->raw('select set_config('.Literal::text((string) $name).', '.Literal::text((string) $value).', true)');
            }
        }
    }

    /** @return array<string,string> */
    private function settings(?Caller $caller): array
    {
        if ($caller === null) {
            return ['socket.role' => '', 'request.jwt.claims' => ''];
        }

        return ['socket.role' => $caller->role, 'request.jwt.claims' => (string) json_encode((object) $caller->claims, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)]
            + array_map(fn ($value) => is_string($value) ? $value : (string) json_encode($value), $caller->settings);
    }

    public static function vaultKey(Project $project): string
    {
        return hash_hmac('sha256', 'socket vault', $project->config['seal_key'] ?? $project->config['jwt_secret']);
    }

    // ------------------------------------------------------------------ rights

    /**
     * The rights on tables, on single columns and on functions. The policies hold what a role may do
     * with a table as well, but an answer of "permission denied" and rights on columns come from here.
     */
    public function mayOrFail(Caller $caller, string $sql): void
    {
        if ($caller->isService()) {
            return;
        }
        $catalog = $this->project->catalog();
        $tokens = Lexer::tokens($sql);
        $name = fn (int $at) => in_array($tokens[$at][0] ?? '', ['id', 'qid'], true) ? $tokens[$at][1] : null;
        $op = fn (int $at, string $text) => ($tokens[$at][0] ?? '') === 'op' && $tokens[$at][1] === $text;
        $aliases = $closed = $with = [];
        foreach ($tokens as $at => $token) {
            if ($token[0] === 'id' && $token[1] === 'as' && $op($at + 1, '(') && $name($at - 1) !== null) {
                $with[] = $name($at - 1);
            }
        }
        for ($at = 0, $count = count($tokens); $at < $count; $at++) {
            $first = $name($at);
            if ($first === null || $op($at - 1, '.')) {
                continue;
            }
            $pair = $op($at + 1, '.') ? $name($at + 2) : null;
            $before = $tokens[$at - 1] ?? ['', ''];
            if ($pair !== null && isset($catalog->functions["{$first}.{$pair}"]) && $op($at + 3, '(')) {
                $this->mayCall($caller, $catalog->functions["{$first}.{$pair}"], $pair);

                continue;
            }
            if ($pair === null && $op($at + 1, '(') && $token[0] !== 'op' && isset($catalog->functions["public.{$first}"])) {
                $this->mayCall($caller, $catalog->functions["public.{$first}"], $first);

                continue;
            }
            $key = $pair !== null ? "{$first}.{$pair}" : "public.{$first}";
            $place = $before[0] === 'id' && in_array($before[1], ['from', 'join', 'into', 'update', 'only', 'using', 'table'], true) || $before[0] === 'op' && $before[1] === ',';
            if (! isset($catalog->tables[$key]) || ($pair === null && (! $place || in_array($first, $with, true)))) {
                continue;
            }
            $right = match (true) {
                $before[1] === 'into' && $before[0] === 'id' => 'insert',
                $before[1] === 'update' && $before[0] === 'id' && ($tokens[$at - 2][1] ?? '') !== 'for' => 'update',
                $before[1] === 'from' && $before[0] === 'id' && ($tokens[$at - 2][1] ?? '') === 'delete' => 'delete',
                default => 'select',
            };
            $may = $catalog->grantedColumns($key, $caller->role, $right);
            if ($may === null) {
                continue;
            }
            $table = $catalog->tables[$key];
            if ($may === []) {
                $this->denied($table);
            }
            $next = $at + ($pair !== null ? 3 : 1);
            $next += ($tokens[$next][0] ?? '') === 'id' && $tokens[$next][1] === 'as' ? 1 : 0;
            $aliases[$name($next) ?? $table['name']] = $key;
            $aliases[$table['name']] = $key;
            $closed[$key] = array_diff(array_map(strval(...), array_keys($table['columns'])), $may);
        }
        if ($closed === []) {
            return;
        }
        $all = array_merge(...array_values($closed));
        foreach ($tokens as $at => $token) {
            $owner = $op($at - 1, '.') ? $aliases[$name($at - 2) ?? ''] ?? null : null;
            if ($token[0] === 'op' && $token[1] === '*' && ($op($at - 1, '.') ? $owner !== null : in_array($tokens[$at - 1][1] ?? '', ['select', ',', 'returning'], true))) {
                $this->denied($catalog->tables[$owner ?? array_key_first($closed)]);
            }
            $column = $name($at);
            if ($column !== null && ! $op($at + 1, '.') && ($owner !== null ? in_array($column, $closed[$owner], true) : (! $op($at - 1, '.') && in_array($column, $all, true)))) {
                $this->denied($catalog->tables[$owner ?? array_key_first(array_filter($closed, fn ($list) => in_array($column, $list, true)))]);
            }
        }
    }

    private function denied(array $table): never
    {
        throw new SqlError('permission denied for '.($table['kind'] === 'view' ? 'view' : 'table')." {$table['name']}", '42501');
    }

    private function mayCall(Caller $caller, array $overloads, string $name): void
    {
        foreach ($overloads as $function) {
            if (array_intersect(['public', $caller->role], $function['grants']) !== []) {
                return;
            }
        }
        throw new SqlError("permission denied for function {$name}", '42501');
    }

    /** Whoever picks rows by a column has to be allowed to read it */
    private function mayFilter(Caller $caller, array $table, string $where): void
    {
        if ($where !== '') {
            $this->mayOrFail($caller, "select 1 from {$this->name($table)} as t where {$where}");
        }
    }

    /** @param ?list<string> $columns */
    private function mayWrite(Caller $caller, array $table, string $right, ?array $columns): void
    {
        $may = $caller->isService() ? null : $this->project->catalog()->grantedColumns("{$table['schema']}.{$table['name']}", $caller->role, $right);
        if ($may !== null && ($may === [] || ($columns !== null && array_diff($columns, $may) !== []))) {
            $this->denied($table);
        }
        if ($table['kind'] === 'view') {
            throw new SqlError("cannot change the view \"{$table['name']}\"", '55000');
        }
    }

    // ------------------------------------------------------------------ queries

    public function cells(Caller $caller, string $sql, array $names): array
    {
        $this->mayOrFail($caller, $sql);
        $list = array_map(fn ($at) => "c{$at}", array_keys($names));
        $cells = implode(', ', array_map(fn ($name) => "coalesce(to_json(q.{$name})::text, 'null')", $list));
        $rows = $this->as($caller, fn () => $this->project->db->raw("select {$cells} from ({$sql}) as q (".implode(', ', $list).')')->fetchAll(\PDO::FETCH_NUM));
        $this->webhooks();

        return array_map(fn ($row) => array_combine($names, $row), $rows);
    }

    /** Whether something asked for a webhook, which goes out right after the answer */
    private function webhooks(): void
    {
        if ($this->project->queued) {
            return;
        }
        $catalog = $this->project->catalog();
        $asks = array_filter($catalog->triggers, fn ($list) => array_filter($list, fn ($trigger) => $trigger['function'] === ['supabase_functions', 'http_request']) !== []) !== []
            || array_filter($catalog->functions, fn ($list) => array_filter($list, fn ($function) => stripos($function['body'], 'net.http_') !== false) !== []) !== [];
        if ($asks) {
            $this->project->queued = (bool) $this->project->db->value('select exists (select 1 from net.http_request_queue where taken_at is null)');
        }
    }

    /**
     * What a statement gave, with the values as the rest of Socket keeps them: moments in UTC
     * without a zone, and lists as JSON.
     *
     * @return array{rows:list<array<string,mixed>>,cols:array<string,string>,count:int}
     */
    public function read(\PDOStatement $statement): array
    {
        $types = [];
        $names = [];
        $width = $statement->columnCount();
        for ($at = 0; $at < $width; $at++) {
            $meta = $statement->getColumnMeta($at);
            $base = $name = (string) $meta['name'];
            for ($n = 1; isset($types[$name]); $n++) {
                $name = "{$base}_{$n}";
            }
            $native = (string) $meta['native_type'];
            $types[$name] = str_starts_with($native, '_') ? Types::canonical(substr($native, 1)).'[]' : ($native === 'timestamp' ? 'timestamp without time zone' : ($native === 'bpchar' ? 'text' : Types::canonical($native)));
            $names[] = $name;
        }
        $rows = $width === 0 ? [] : $statement->fetchAll(\PDO::FETCH_NUM);
        foreach ($rows as $index => $row) {
            foreach ($row as $at => $value) {
                $row[$at] = $value === null ? null : self::plain($value, $types[$names[$at]]);
            }
            $rows[$index] = array_combine($names, $row);
        }

        return ['rows' => $rows, 'cols' => $types, 'count' => $width === 0 ? $statement->rowCount() : count($rows)];
    }

    private static function plain(mixed $value, string $type): mixed
    {
        return match (Types::kind($type)) {
            'array' => is_string($value) && ($list = Values::parseArray(preg_replace('/^\[[\d:\[\]-]+\]=/', '', $value))) !== null ? Json::encode(self::typed($list, (string) Types::element($type))) : $value,
            'bytes' => is_resource($value) ? stream_get_contents($value) : $value,
            'num' => is_string($value) && in_array(Types::base($type), ['real', 'double precision'], true) && is_numeric($value) ? (float) $value : $value,
            default => $value,
        };
    }

    private static function typed(array $list, string $type): array
    {
        return array_map(fn ($item) => is_array($item) ? self::typed($item, $type) : ($item === null ? null : match (Types::kind($type)) {
            'bool' => $item === 't',
            'int', 'num' => is_numeric($item) ? $item + 0 : $item,
            'json' => json_decode($item),
            'tstz' => Values::toPhp($item, $type),
            default => $item,
        }), $list);
    }

    public function run(Caller $caller, string $sql): array
    {
        $statements = Lexer::statements($sql);
        if (count($statements) !== 1) {
            throw new SqlError('One statement at a time', '42601');
        }
        $this->mayOrFail($caller, $statements[0]);
        $result = $this->as($caller, fn () => $this->read($this->project->db->raw($statements[0])));
        $result['rows'] = array_map(function (array $row) use ($result) {
            foreach ($row as $name => $value) {
                $row[$name] = Values::toPhp($value, $result['cols'][$name]);
            }

            return $row;
        }, $result['rows']);
        $this->webhooks();

        return $result;
    }

    // ------------------------------------------------------------------ rows that come as JSON

    private function name(array $table): string
    {
        return Db::quote($table['schema']).'.'.Db::quote($table['name']);
    }

    /** The rows of a JSON list as a table: "json_to_recordset(…) as j (a int, b text)" */
    private function records(array $table, array $rows, array $columns): string
    {
        $dump = new Dump($this->project->catalog());

        return 'json_to_recordset('.Literal::text(Json::encode($rows)).'::json) as j ('.implode(', ', array_map(fn ($name) => Db::quote($name).' '.$dump->type($table['columns'][$name]['type']), $columns)).')';
    }

    private function returning(array $table, bool $keys): string
    {
        return $keys ? ' returning '.implode(', ', array_map(fn ($name) => 't.'.Db::quote($name).'::text', Catalog::key($table))) : '';
    }

    /** @return list<array> */
    private function keys(\PDOStatement $done, array $table, bool $keys): array
    {
        if (! $keys) {
            return array_fill(0, $done->rowCount(), []);
        }
        $names = Catalog::key($table);

        return array_map(fn ($row) => array_combine($names, $row), $done->fetchAll(\PDO::FETCH_NUM));
    }

    public function insert(Caller $caller, array $table, array $rows, array $columns, ?array $conflict, bool $defaults, bool $keys = true): array
    {
        $this->mayWrite($caller, $table, 'insert', $columns);
        // Rows that leave out the same columns go in together
        $groups = [];
        foreach ($rows as $row) {
            $given = $defaults ? array_values(array_filter($columns, fn ($name) => array_key_exists($name, $row))) : $columns;
            $last = array_key_last($groups);
            if ($last !== null && $groups[$last][0] === $given) {
                $groups[$last][1][] = $row;
            } else {
                $groups[] = [$given, [$row]];
            }
        }
        $done = $this->as($caller, function () use ($table, $groups, $conflict, $keys) {
            $done = [];
            foreach ($groups as [$given, $rows]) {
                $done = [...$done, ...$this->insertGroup($table, $rows, $given, $conflict, $keys)];
            }

            return $done;
        });
        $this->webhooks();

        return $done;
    }

    private function insertGroup(array $table, array $rows, array $columns, ?array $conflict, bool $keys, string $overriding = ''): array
    {
        $db = $this->project->db;
        $list = implode(', ', array_map(Db::quote(...), $columns));
        $tail = '';
        if ($conflict !== null) {
            $tail = ' on conflict'.($conflict['columns'] === null ? '' : ' ('.implode(', ', array_map(Db::quote(...), $conflict['columns'])).')')
                .($conflict['update'] && $columns !== [] ? ' do update set '.implode(', ', array_map(fn ($name) => Db::quote($name).' = excluded.'.Db::quote($name), $columns)) : ' do nothing');
        }
        $tail .= $this->returning($table, $keys);
        if ($columns === []) {
            $done = [];
            foreach ($rows as $row) {
                $done = [...$done, ...$this->keys($db->raw("insert into {$this->name($table)} as t default values{$tail}"), $table, $keys)];
            }

            return $done;
        }

        return $this->keys($db->raw("insert into {$this->name($table)} as t ({$list}){$overriding} select {$list} from {$this->records($table, $rows, $columns)}{$tail}"), $table, $keys);
    }

    public function update(Caller $caller, array $table, string $where, array $values, bool $keys = true): array
    {
        $columns = array_map(strval(...), array_keys($values));
        $this->mayWrite($caller, $table, 'update', $columns);
        $this->mayFilter($caller, $table, $where);
        $set = implode(', ', array_map(fn ($name) => Db::quote($name).' = j.'.Db::quote($name), $columns));
        $sql = "update {$this->name($table)} as t set {$set} from {$this->records($table, [$values], $columns)}".($where === '' ? '' : " where {$where}").$this->returning($table, $keys);
        $done = $this->as($caller, fn () => $this->keys($this->project->db->raw($sql), $table, $keys));
        $this->webhooks();

        return $done;
    }

    public function delete(Caller $caller, array $table, string $where, ?\Closure $first = null): int
    {
        $this->mayWrite($caller, $table, 'delete', null);
        $this->mayFilter($caller, $table, $where);
        $count = $this->as($caller, function () use ($table, $where, $first) {
            $names = Catalog::key($table);
            $db = $this->project->db;
            $filter = $where === '' ? '' : " where {$where}";
            if ($first !== null) {
                // The rows are read while they are there, and locked so that the same ones go
                $keys = $this->keys($db->raw('select '.implode(', ', array_map(fn ($name) => 't.'.Db::quote($name).'::text', $names))." from {$this->name($table)} as t{$filter} for update"), $table, true);
                if ($keys === []) {
                    return 0;
                }
                $first($keys);
                $filter = ' where '.$this->byKeys($table, $keys, 't');
            }

            return $db->raw("delete from {$this->name($table)} as t{$filter}")->rowCount();
        });
        $this->webhooks();

        return $count;
    }

    public function byKeys(array $table, array $keys, string $alias): string
    {
        $names = Catalog::key($table);
        $text = fn (mixed $value) => Literal::text(is_string($value) ? $value : (string) json_encode($value));
        if (count($names) === 1) {
            return $alias.'.'.Db::quote($names[0]).' in ('.implode(', ', array_map(fn ($key) => $text($key[$names[0]]), $keys)).')';
        }

        return '('.implode(' or ', array_map(fn ($key) => '('.implode(' and ', array_map(fn ($name) => $alias.'.'.Db::quote($name).' = '.$text($key[$name]), $names)).')', $keys)).')';
    }

    // ------------------------------------------------------------------ whole scripts

    public function transaction(callable $work, bool $readonly = false): mixed
    {
        return $this->project->db->transaction(function (Db $db) use ($work, $readonly) {
            if ($readonly && ! $db->reading) {
                $db->raw('set transaction read only');
                $db->reading = true;
                try {
                    return $work($db);
                } finally {
                    $db->reading = false;
                }
            }

            return $work($db);
        });
    }

    public function script(string $sql, bool $dry = false): array
    {
        $done = (new PostgresScript($this->project, $this))->run($sql, $dry);
        $this->webhooks();

        return $done;
    }

    public function refresh(): bool
    {
        $version = $this->project->catalog()->version;
        $this->project->useCatalog(null);

        return $this->project->catalog()->version !== $version;
    }

    public function load(array $table, array $rows, bool $skip): int
    {
        if ($table['kind'] === 'view') {
            throw new Fail(400, 'bad_input', 'Rows cannot be written to a view');
        }
        $groups = [];
        foreach ($rows as $row) {
            $columns = array_map(strval(...), array_keys($row));
            $groups[implode("\0", $columns)] ??= [$columns, []];
            $groups[implode("\0", $columns)][1][] = $row;
        }

        return $this->as(Caller::service(), function () use ($table, $groups, $skip) {
            $count = 0;
            foreach ($groups as [$columns, $rows]) {
                $count += count($this->insertGroup($table, $rows, $columns, $skip ? ['columns' => null, 'update' => false] : null, false, ' overriding system value'));
            }
            foreach ($table['columns'] as $column) {
                if ($column['identity'] !== null && $count > 0) {
                    $sequence = 'pg_get_serial_sequence('.Literal::text($this->name($table)).', '.Literal::text($column['name']).')';
                    $name = Db::quote($column['name']);
                    // The next number comes after the highest one, and never goes back
                    $this->project->db->raw("select setval({$sequence}, m.top) from (select max({$name}) as top from {$this->name($table)}) as m where m.top > coalesce(pg_sequence_last_value({$sequence}::regclass), 0)");
                }
            }

            return $count;
        });
    }

    public function build(string $sql, bool $dry, \Closure $rows): void
    {
        (new PostgresScript($this->project, $this))->run($sql, $dry, function () use ($rows) {
            $db = $this->project->db;
            $keys = [];
            foreach ($this->project->catalog()->tables as $key => $table) {
                foreach (Catalog::isReserved($table['schema']) ? [] : $table['fks'] as $foreign) {
                    $keys[] = 'alter table '.$this->name($table).' alter constraint '.Db::quote($foreign['name']);
                }
            }
            foreach ($keys as $change) {
                $db->raw("{$change} deferrable initially deferred");
            }
            $rows();
            $db->raw('set constraints all immediate');
            foreach ($keys as $change) {
                $db->raw("{$change} not deferrable");
            }
        });
    }
}
