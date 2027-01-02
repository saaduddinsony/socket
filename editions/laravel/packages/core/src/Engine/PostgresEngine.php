<?php

namespace Socket\Core\Engine;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;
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

    /** @var array<string,true> the functions that are being looked into */
    private array $inside = [];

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
        $this->unlock();
        $this->project->db->raw('select '.implode(', ', array_map(fn ($name, $value) => 'set_config('.Literal::text($name).', '.Literal::text($value).', true)', array_keys($settings), $settings)));
        $this->now = $caller;
        if ($caller !== null) {
            foreach ($caller->live as $name => $value) {
                $this->project->db->raw('select set_config('.Literal::text((string) $name).', '.Literal::text((string) $value).', true)');
            }
        }
    }

    /** Tells this connection the key of the vault */
    private function unlock(): void
    {
        if ($this->project->db->veiled) {
            $this->project->db->raw("select set_config('socket.vault', '', false)");
            $this->keyed = false;

            return;
        }
        if (! $this->keyed) {
            // As a parameter, because other connections of the same user see the text of a query
            $this->project->db->run("select set_config('socket.vault', ?, false)", [self::vaultKey($this->project)]);
            $this->keyed = true;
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
        $this->mayRun($caller, Lexer::tokens($sql));
    }

    /**
     * @param  ?list<string>  $own  names that stand for a value of the function that this is a statement of
     */
    private function mayRun(Caller $caller, array $tokens, ?array $own = null): void
    {
        if ($caller->isService()) {
            return;
        }
        $catalog = $this->project->catalog();
        $name = fn (int $at) => in_array($tokens[$at][0] ?? '', ['id', 'qid'], true) ? $tokens[$at][1] : null;
        $op = fn (int $at, string $text) => ($tokens[$at][0] ?? '') === 'op' && $tokens[$at][1] === $text;
        $word = fn (int $at, string ...$words) => ($tokens[$at][0] ?? '') === 'id' && in_array($tokens[$at][1], $words, true);
        // Columns that may not be read, by table, and the places where a column is only written
        $aliases = $closed = $with = $written = [];
        foreach ($tokens as $at => $token) {
            if ($word($at, 'as') && $op($at + 1, '(') && $name($at - 1) !== null) {
                $with[] = $name($at - 1);
            }
        }
        for ($at = 0, $count = count($tokens); $at < $count; $at++) {
            $first = $name($at);
            if ($first === null || $op($at - 1, '.')) {
                continue;
            }
            $pair = $op($at + 1, '.') ? $name($at + 2) : null;
            $end = $at + ($pair !== null ? 3 : 1);
            if ($op($end, '(')) {
                if ($pair !== null && in_array($first, $own === null ? ['vault', 'cron', 'net'] : ['vault', 'cron'], true)) {
                    throw new SqlError("permission denied for function {$pair}", '42501');
                }
                $overloads = $catalog->functions[$pair !== null ? "{$first}.{$pair}" : "public.{$first}"] ?? null;
                if ($overloads !== null) {
                    $this->mayCall($caller, $overloads, $pair ?? $first);

                    continue;
                }
                if (! $word($at - 1, 'into')) {
                    continue;
                }
            }
            $key = $pair !== null ? "{$first}.{$pair}" : "public.{$first}";
            $place = $word($at - 1, 'from', 'join', 'into', 'update', 'only', 'using', 'table') || $op($at - 1, ',');
            if (! isset($catalog->tables[$key])) {
                if ($pair !== null && $place && Catalog::isReserved($first) && ! str_starts_with($first, 'pg_') && $first !== 'information_schema') {
                    throw new SqlError("permission denied for relation {$pair}", '42501');
                }

                continue;
            }
            if ($pair === null && (! $place || in_array($first, $with, true))) {
                continue;
            }
            $right = match (true) {
                $word($at - 1, 'into') => 'insert',
                $word($at - 1, 'update') && ! $word($at - 2, 'for') => 'update',
                $word($at - 1, 'from') && $word($at - 2, 'delete') => 'delete',
                default => 'select',
            };
            $table = $catalog->tables[$key];
            $may = $catalog->grantedColumns($key, $caller->role, $right);
            if ($may === []) {
                $this->denied($table);
            }
            if ($table['kind'] === 'view' && ! $table['materialized']) {
                // It looks with the rights of whoever asks, so they need them for what it reads
                $this->mayRun($caller, Lexer::tokens($table['sql']), $own);
            }
            $end += $word($end, 'as') ? 1 : 0;
            $alias = $word($end, 'set', 'where', 'returning', 'on', 'order', 'group', 'limit', 'values', 'select', 'default') ? null : $name($end);
            $aliases[$alias ?? $table['name']] = $key;
            $targets = $right === 'insert' ? $this->targets($tokens, $end + ($alias === null ? 0 : 1), false) : ($right === 'update' ? $this->targets($tokens, $end, true) : []);
            if ($may !== null && array_diff($targets, $may) !== []) {
                $this->denied($table);
            }
            $written += $targets;
            if ($right === 'insert') {
                // … on conflict (id) do update set name = excluded.name
                for ($more = $end; $more < $count && ! ($word($more, 'do') && $word($more + 1, 'update')); $more++);
                $targets = $more < $count ? $this->targets($tokens, $more, true) : [];
                $may = $catalog->grantedColumns($key, $caller->role, 'update');
                if ($targets !== [] && $may !== null && array_diff($targets, $may) !== []) {
                    $this->denied($table);
                }
                $written += $targets;
            }
            $may = $catalog->grantedColumns($key, $caller->role, 'select');
            if ($may !== null) {
                $closed[$key] = array_diff(array_map(strval(...), array_keys($table['columns'])), $may);
            }
        }
        if ($closed === []) {
            return;
        }
        $all = array_merge(...array_values($closed));
        foreach ($tokens as $at => $token) {
            $owner = $op($at - 1, '.') ? $aliases[$name($at - 2) ?? ''] ?? null : null;
            if ($token[0] === 'op' && $token[1] === '*' && ($op($at - 1, '.') ? isset($closed[$owner ?? '']) : $word($at - 1, 'select', 'returning', 'distinct', 'all') || $op($at - 1, ','))) {
                $this->denied($catalog->tables[$owner ?? array_key_first($closed)]);
            }
            $column = $name($at);
            if ($column === null || $op($at + 1, '.') || isset($written[$at]) || ($owner === null && in_array($column, $own ?? [], true))) {
                continue;
            }
            if ($owner !== null) {
                if (in_array($column, $closed[$owner] ?? [], true)) {
                    $this->denied($catalog->tables[$owner]);
                }
            } elseif (! $op($at - 1, '.')) {
                // The name of the table itself stands for the whole row
                $whole = isset($aliases[$column]) && isset($closed[$aliases[$column]]) && ! $word($at - 1, 'from', 'join', 'into', 'update', 'only', 'using', 'table', 'as') && ! ($op($at - 1, ',') && $this->inFrom($tokens, $at)) && ! ($name($at - 1) !== null && ! $word($at - 1, 'select', 'returning', 'where', 'and', 'or', 'not', 'on', 'by', 'distinct', 'when', 'then', 'else', 'in', 'case'));
                if ($whole || in_array($column, $all, true)) {
                    $this->denied($catalog->tables[$whole ? $aliases[$column] : array_key_first(array_filter($closed, fn ($list) => in_array($column, $list, true)))]);
                }
            }
        }
    }

    /** Whether a comma at this place goes on with a list of tables */
    private function inFrom(array $tokens, int $at): bool
    {
        for ($depth = 0; $at-- > 0;) {
            [$type, $text] = $tokens[$at];
            $depth += $type !== 'op' ? 0 : ($text === ')' ? 1 : ($text === '(' ? -1 : 0));
            if ($depth < 0) {
                return false;
            }
            if ($depth === 0 && $type === 'id' && in_array($text, ['from', 'select', 'where', 'returning', 'by', 'set', 'using'], true)) {
                return in_array($text, ['from', 'using'], true);
            }
        }

        return false;
    }

    /** The columns that are written: a list in brackets, or what stands left of each "=" after SET. @return array<int,string> by place */
    private function targets(array $tokens, int $at, bool $set): array
    {
        $is = fn (int $at, string $text) => ($tokens[$at][0] ?? '') === 'op' && $tokens[$at][1] === $text;
        $found = [];
        $list = function (int &$at) use (&$found, $tokens, $is) {
            for ($at++; isset($tokens[$at]) && ! $is($at, ')') && $tokens[$at][0] !== 'end'; $at++) {
                if (in_array($tokens[$at][0], ['id', 'qid'], true)) {
                    $found[$at] = $tokens[$at][1];
                }
            }
        };
        if (! $set) {
            if ($is($at, '(') && ! in_array($tokens[$at + 1][1], ['select', 'with', 'values'], true)) {
                $list($at);
            }

            return $found;
        }
        while ($tokens[$at][0] !== 'end' && ! ($tokens[$at][0] === 'id' && $tokens[$at][1] === 'set')) {
            $at++;
        }
        $start = true;
        for ($at++, $depth = 0; isset($tokens[$at]) && $tokens[$at][0] !== 'end'; $at++) {
            [$type, $text] = $tokens[$at];
            if ($depth === 0 && $type === 'id' && in_array($text, ['from', 'where', 'returning'], true)) {
                break;
            }
            if ($start) {
                $start = false;
                if ($is($at, '(')) {
                    $list($at);
                } else {
                    $found[$at] = $text;
                }

                continue;
            }
            $depth += $type !== 'op' ? 0 : ($text === '(' ? 1 : ($text === ')' ? -1 : 0));
            if ($depth < 0) {
                break;
            }
            $start = $depth === 0 && $type === 'op' && $text === ',';
        }

        return $found;
    }

    private function denied(array $table): never
    {
        throw new SqlError('permission denied for '.($table['kind'] === 'view' ? 'view' : 'table')." {$table['name']}", '42501');
    }

    private function mayCall(Caller $caller, array $overloads, string $name): void
    {
        $error = new SqlError("permission denied for function {$name}", '42501');
        foreach ($overloads as $function) {
            if (array_intersect(['public', $caller->role], $function['grants']) !== []) {
                try {
                    $this->mayInside($caller, $function);

                    return;
                } catch (SqlError $error) {
                }
            }
        }
        throw $error;
    }

    /**
     * A function that isn't "security definer" does what whoever calls it may do. All callers are one user of the
     * database here, so what it is going to do is looked at first. What it puts together as text can't be seen.
     */
    private function mayInside(Caller $caller, array $function): void
    {
        $key = "{$function['schema']}.{$function['name']}";
        if ($function['definer'] || ! in_array($function['language'], ['sql', 'plpgsql'], true) || Catalog::isReserved($function['schema']) || isset($this->inside[$key])) {
            return;
        }
        $code = $function['language'] === 'plpgsql';
        $own = array_values(array_filter(array_map(fn ($arg) => $arg['name'] ?? null, $function['args'])));
        $tokens = Lexer::tokens($function['body'] !== '' ? $function['body'] : (string) stristr($function['sql'], 'begin atomic'));
        $is = fn (int $at, string ...$words) => ($tokens[$at][0] ?? '') === 'id' && in_array($tokens[$at][1], $words, true);
        $op = fn (int $at, string $text) => ($tokens[$at][0] ?? '') === 'op' && $tokens[$at][1] === $text;
        $pieces = [];
        $declares = $open = $merge = false;
        $cases = 0;
        if ($code) {
            $own = [...$own, ...array_map(strval(...), array_column($function['table'] ?? [], 'name'))];
        }
        for ($at = 0, $count = count($tokens); $at < $count; $at++) {
            $declares = $code && ($declares ? ! $is($at, 'begin') : $is($at, 'declare'));
            if ($declares && in_array($tokens[$at][0], ['id', 'qid'], true) && ($op($at - 1, ';') || $is($at - 1, 'declare'))) {
                $own[] = $tokens[$at][1];
            }
            if ($op($at, ';') || ($code && $cases <= 0 && ! $merge && $is($at, 'loop', 'then'))) {
                $open = false;
            } elseif (! $open && $is($at, 'select', 'insert', 'update', 'delete', 'with', 'perform', 'merge') && ! $op($at - 1, '.')) {
                $open = true;
                $merge = $is($at, 'merge');
                $cases = 0;
                $pieces[] = [];
            }
            if (! $open || $merge) {
                continue;
            }
            $cases += $is($at, 'case') ? 1 : ($is($at, 'end') ? -1 : 0);
            if ($code && $is($at, 'into') && ! $is($at - 1, 'insert', 'merge')) {
                // … into strict a, b.c
                for ($at += $is($at + 1, 'strict') ? 2 : 1; $op($at + 1, '.') || $op($at + 1, ','); $at += 2);

                continue;
            }
            $pieces[count($pieces) - 1][] = $code && $is($at, 'perform') ? ['id', 'select'] + $tokens[$at] : $tokens[$at];
        }
        $this->inside[$key] = true;
        try {
            foreach ($pieces as $piece) {
                $this->mayRun($caller, [...$piece, ['end', '']], $own);
            }
        } finally {
            unset($this->inside[$key]);
        }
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

    public function sees(Caller $caller, array $table, string $record): bool
    {
        $policies = $this->project->catalog()->policiesFor("{$table['schema']}.{$table['name']}", 'select', $caller->role);
        $open = array_filter($policies, fn ($policy) => ($policy['permissive'] ?? true) && $policy['using'] !== null);
        if ($open === []) {
            return false;
        }
        $rules = ['('.implode(') or (', array_column($open, 'using')).')', ...array_column(array_filter($policies, fn ($policy) => ! ($policy['permissive'] ?? true)), 'using')];
        $name = $this->name($table);

        return $this->cells($caller, "select 1 from json_populate_record(null::{$name}, ".Literal::text($record).'::json) as '.Db::quote($table['name']).' where ('.implode(') and (', $rules).')', ['one']) !== [];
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
                $row[$at] = $value === null || $types[$names[$at]] === 'void' ? null : self::plain($value, $types[$names[$at]]);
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

        return 'json_to_recordset('.Literal::text(Json::exact(Json::encode($rows))).'::json) as j ('.implode(', ', array_map(fn ($name) => Db::quote($name).' '.$dump->type($table['columns'][$name]['type']), $columns)).')';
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
        if ($conflict !== null && $conflict['update'] && $columns !== []) {
            $this->mayWrite($caller, $table, 'update', $columns);
        }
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
                // A rule or a trigger may keep some of them. Then it is done again with those that go.
                do {
                    $wanted = $keys;
                    $db->raw('savepoint socket_delete');
                    $first($keys);
                    $keys = $this->keys($db->raw("delete from {$this->name($table)} as t where {$this->byKeys($table, $keys, 't')}".$this->returning($table, true)), $table, true);
                    count($keys) < count($wanted) && $db->raw('rollback to savepoint socket_delete');
                } while ($keys !== [] && count($keys) < count($wanted));
                $keys === [] && $first([]);

                return count($keys);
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
        if ($this->project->db->veiled) {
            return $this->behindVeil($work);
        }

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

    /** For somebody who may only look. It is always rolled back, and what Veil took away comes back with that. */
    private function behindVeil(callable $work): mixed
    {
        $db = $this->project->db;
        if ($db->reading) {
            return $db->transaction($work);
        }
        if ($db->inTransaction()) {
            throw new \LogicException('A transaction is open already');
        }
        $this->unlock();
        $end = new \Socket\Core\Rest\Rehearsal;
        $done = null;
        $db->reading = true;
        try {
            $db->transaction(function (Db $db) use ($work, $end, &$done) {
                Veil::draw($db);
                $done = $work($db);
                throw $end;
            });
        } catch (\Socket\Core\Rest\Rehearsal $error) {
            if ($error !== $end) {
                throw $error;
            }
        } finally {
            $db->reading = false;
        }

        return $done;
    }

    /**
     * Postgres itself says which tables a query reads: it makes a view of it first, writes down what the
     * view rests on, and all of that is rolled back. Nothing runs before the answer is known.
     */
    public function look(string $sql, array $only, int $most = 1000): array
    {
        $db = $this->project->db;
        if ($db->inTransaction()) {
            throw new \LogicException('A transaction is open already');
        }
        $was = $db->veiled;
        $db->veiled = true;
        $end = new \Socket\Core\Rest\Rehearsal;
        $rows = [];
        try {
            $db->transaction(function (Db $db) use ($sql, $only, $most, $end, &$rows) {
                $db->raw("set local statement_timeout = '30s'");
                $db->raw("set local lock_timeout = '5s'");
                $rows = $this->as(Caller::service(), function () use ($db, $sql, $only, $most) {
                    // It has to be one statement that gives rows. As text inside another it could be more.
                    $db->run('select socket.look(?)', [$sql]);
                    $db->raw('close socket_look');
                    $db->raw("create view socket.seen as select 1 as one from (\n{$sql}\n) as q");
                    $this->mayLook($only);
                    $db->raw('drop view socket.seen');
                    $db->raw('set transaction read only');
                    $db->run('select socket.look(?)', [$sql]);

                    return $this->read($db->raw('fetch '.$most.' from socket_look'));
                });
                throw $end;
            });
        } catch (\Socket\Core\Rest\Rehearsal $error) {
            if ($error !== $end) {
                throw $error;
            }
        } finally {
            $db->veiled = $was;
        }

        return ['rows' => $rows['rows'], 'cols' => $rows['cols']];
    }

    /** @param list<string> $only */
    private function mayLook(array $only): void
    {
        $rests = $this->project->db->all("select d.refclassid::regclass::text as kind, coalesce(cn.nspname || '.' || c.relname, p.proname, o.oprname) as name,
                exists (select from pg_catalog.pg_depend e where e.classid = d.refclassid and e.objid = d.refobjid and e.deptype = 'e') as extension
            from pg_catalog.pg_rewrite r join pg_catalog.pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = r.oid
            left join pg_catalog.pg_class c on d.refclassid = 'pg_class'::regclass and c.oid = d.refobjid left join pg_catalog.pg_namespace cn on cn.oid = c.relnamespace
            left join pg_catalog.pg_proc p on d.refclassid = 'pg_proc'::regclass and p.oid = d.refobjid
            left join pg_catalog.pg_operator o on d.refclassid = 'pg_operator'::regclass and o.oid = d.refobjid
            where r.ev_class = 'socket.seen'::regclass and d.refobjid <> 'socket.seen'::regclass");
        foreach ($rests as ['kind' => $kind, 'name' => $name, 'extension' => $extension]) {
            if ($kind === 'pg_class' && ! in_array($name, $only, true)) {
                throw new SqlError("permission denied for table {$name}", '42501');
            }
            if (in_array($kind, ['pg_proc', 'pg_operator'], true) && ! $extension) {
                throw new SqlError("permission denied for function {$name}", '42501');
            }
        }
    }

    public function script(string $sql, bool $dry = false): array
    {
        if ($this->project->db->veiled && ! $this->project->db->reading) {
            throw new \LogicException('Somebody who may only look runs nothing outside a transaction that reads');
        }
        $this->unlock();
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

        $done = $this->as(Caller::service(), function () use ($table, $groups, $skip) {
            $count = 0;
            foreach ($groups as [$columns, $rows]) {
                $count += count($this->insertGroup($table, $rows, $columns, $skip ? ['columns' => null, 'update' => false] : null, false, ' overriding system value'));
            }
            $count > 0 && $this->nextNumbers($table);

            return $count;
        });
        $this->webhooks();

        return $done;
    }

    private function nextNumbers(array $table): void
    {
        foreach ($table['columns'] as $column) {
            if ($column['identity'] !== null) {
                $sequence = 'pg_get_serial_sequence('.Literal::text($this->name($table)).', '.Literal::text($column['name']).')';
                $name = Db::quote($column['name']);
                // The next number comes after the highest one, and never goes back
                $this->project->db->raw("select setval({$sequence}, m.top) from (select max({$name}) as top from {$this->name($table)}) as m where m.top > coalesce(pg_sequence_last_value({$sequence}::regclass), 0)");
            }
        }
    }

    /**
     * Runs the work with the triggers off that people wrote on these tables. Only a superuser can keep
     * triggers quiet for one connection, so they are switched off in the table, until the end of this
     * transaction. Others can read it in that time, and a write of theirs waits and then wakes them. If the
     * connection breaks, Postgres takes all of it back. Its own checks of links stay on, and so does what
     * Socket needs for live messages.
     *
     * @param  list<string>  $tables  as SQL names
     */
    private function silence(array $tables, \Closure $work): mixed
    {
        $db = $this->project->db;
        $list = implode(', ', array_map(fn ($name) => Literal::text($name).'::regclass', $tables));
        $find = "select t.tgrelid::regclass::text as place, t.tgname::text as name, t.tgenabled::text as state from pg_catalog.pg_trigger t
            where t.tgrelid in (select unnest(array[{$list}]) union select tree.relid from unnest(array[{$list}]) one cross join lateral pg_catalog.pg_partition_tree(one) tree)
                and not t.tgisinternal and t.tgenabled <> 'D' and t.tgname not like 'socket:%' order by t.tgrelid, t.tgname";
        $found = $db->raw($find)->fetchAll();
        if ($found === []) {
            return $work();
        }
        $db->raw("set local lock_timeout = '3s'");
        try {
            foreach ($found as $trigger) {
                $db->raw("alter table only {$trigger['place']} disable trigger ".Db::quote($trigger['name']));
            }
            $done = $work();
        } catch (DbError $error) {
            throw $error->sqlstate === '55P03' ? new SqlError('Somebody else is writing to this table. Nothing of this page was written. Send it again.', '55P03') : $error;
        }
        foreach ($found as $trigger) {
            $db->raw("alter table only {$trigger['place']} enable ".(['A' => 'always ', 'R' => 'replica '][$trigger['state']] ?? '').'trigger '.Db::quote($trigger['name']));
        }

        return $done;
    }

    public function quietly(array $tables, \Closure $work): mixed
    {
        return $this->project->db->transaction(fn () => $this->silence(array_map($this->project->table(...), $tables), fn () => $work(new \Socket\Core\Data\Own($this->project))));
    }

    /**
     * Postgres can't pass over rows that are there already when a key of the table is looked at only at the
     * end of a transaction. For such a table, this is the condition that leaves those rows out.
     */
    private function here(array $table): ?string
    {
        $name = $this->name($table);

        return $this->project->db->value("select string_agg('not exists (select 1 from ' || ".Literal::text($name)." || ' as h where ' || k.same || ')', ' and ')
            from (select string_agg(format('h.%1\$I = p.%1\$I', a.attname), ' and ') as same from pg_catalog.pg_constraint c join pg_catalog.pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
                where c.conrelid = ".Literal::text($name)."::regclass and c.contype in ('p', 'u') group by c.oid order by c.oid) k
            where exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = ".Literal::text($name)."::regclass and c.contype in ('p', 'u', 'x') and c.condeferrable)");
    }

    public function loadQuietly(array $parts, bool $skip): array
    {
        $done = $this->as(Caller::service(), function () use ($parts, $skip) {
            $db = $this->project->db;
            $pages = [];
            foreach ($parts as $part => ['table' => $table, 'rows' => $rows]) {
                if ($rows === []) {
                    continue;
                }
                $pages["{$table['schema']}.{$table['name']}"] = $part;
                $db->raw("create temporary table socket_page_{$part} as select (e.n - 1)::int as \"socket:n\", r.* from json_array_elements(".Literal::text(Json::exact(Json::encode($rows)))."::json) with ordinality e(one, n)
                    cross join lateral json_populate_record(null::{$this->name($table)}, e.one) r");
                $db->raw("analyze socket_page_{$part}");
            }
            $waiting = $this->keepOut($parts, $pages);

            // One statement for all tables, because Postgres looks at links when a statement has ended
            $writes = $counts = [];
            foreach ($pages as $part) {
                $table = $parts[$part]['table'];
                // Rows that leave out the same columns go in together, so that each gets its defaults
                $groups = [];
                foreach ($parts[$part]['rows'] as $number => $row) {
                    $groups[implode("\0", array_keys($row))] ??= [array_keys($row), []];
                    $groups[implode("\0", array_keys($row))][1][] = $number;
                }
                $here = $skip ? $this->here($table) : null;
                foreach (array_values($groups) as $index => [$columns, $numbers]) {
                    $list = implode(', ', array_map(fn ($name) => Db::quote((string) $name), $columns));
                    $where = array_filter([count($groups) > 1 ? '"socket:n" = any('.Literal::text('{'.implode(',', $numbers).'}').'::int[])' : null, $here]);
                    $from = " from socket_page_{$part} as p".($where === [] ? '' : ' where '.implode(' and ', $where)).' order by "socket:n"';
                    $writes[] = "came_{$part}_{$index} as (insert into {$this->name($table)} ({$list}) overriding system value select {$list}{$from}".($skip && $here === null ? ' on conflict do nothing' : '').' returning 1)';
                    $counts[$part][] = "(select count(*) from came_{$part}_{$index})";
                }
            }
            $inserted = array_fill(0, count($parts), 0);
            if ($writes !== []) {
                $row = $this->silence(array_map(fn ($part) => $this->name($parts[$part]['table']), array_values($pages)), fn () => $db->raw('with '.implode(', ', $writes).' select '
                    .implode(', ', array_map(fn ($part) => implode(' + ', $counts[$part])." as n_{$part}", array_keys($counts))))->fetch());
                foreach (array_keys($counts) as $part) {
                    $inserted[$part] = (int) $row["n_{$part}"];
                    $inserted[$part] > 0 && $this->nextNumbers($parts[$part]['table']);
                }
            }
            foreach ($pages as $part) {
                $db->raw("drop table socket_page_{$part}");
            }

            return ['inserted' => $inserted, 'waiting' => $waiting];
        });
        $this->webhooks();

        return $done;
    }

    /**
     * Takes the rows off their pages whose link leads neither into the database nor to a row on a page.
     * One that goes can take others with it, so this goes round until nobody goes.
     */
    private function keepOut(array $parts, array $pages): array
    {
        $waiting = [];
        do {
            $gone = 0;
            foreach ($pages as $part) {
                foreach ($parts[$part]['table']['fks'] as $link) {
                    $to = implode('.', $link['ref']);
                    $same = implode(' and ', array_map(fn ($own, $other) => 'r.'.Db::quote($other).' = p.'.Db::quote($own), $link['columns'], $link['refcols']));
                    $filled = implode(' and ', array_map(fn ($own) => 'p.'.Db::quote($own).' is not null', $link['columns']));
                    $missing = fn (string $place) => "not exists (select 1 from {$place} r where {$same})";
                    $rows = $this->project->db->raw("with gone as (delete from socket_page_{$part} p where {$filled} and ".$missing(Db::quote($link['ref'][0]).'.'.Db::quote($link['ref'][1]))
                        .(isset($pages[$to]) ? ' and '.$missing("socket_page_{$pages[$to]}") : '').' returning p."socket:n" as n) select n from gone')->fetchAll(\PDO::FETCH_COLUMN);
                    foreach ($rows as $row) {
                        $waiting[] = ['part' => $part, 'row' => (int) $row, 'link' => $link['name'], 'to' => $to];
                    }
                    $gone += count($rows);
                }
            }
        } while ($gone > 0);
        usort($waiting, fn ($a, $b) => [$a['part'], $a['row'], $a['link']] <=> [$b['part'], $b['row'], $b['link']]);

        return $waiting;
    }

    public function build(string $sql, bool $dry, \Closure $rows): void
    {
        (new PostgresScript($this->project, $this))->run($sql, $dry, function () use ($rows) {
            $db = $this->project->db;
            // The links of a table in parts are changed with the table: Postgres refuses to change those of its parts.
            $links = $db->all("select n.nspname, r.relname, c.conname from pg_constraint as c join pg_class as r on r.oid = c.conrelid join pg_namespace as n on n.oid = r.relnamespace where c.contype = 'f' and c.conparentid = 0 and not c.condeferrable order by c.oid");
            $keys = [];
            foreach ($links as $link) {
                Catalog::isReserved($link['nspname']) || $keys[] = 'alter table '.Db::quote($link['nspname']).'.'.Db::quote($link['relname']).' alter constraint '.Db::quote($link['conname']);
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
