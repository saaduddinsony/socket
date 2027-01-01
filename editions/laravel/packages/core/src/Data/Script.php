<?php

namespace Socket\Core\Data;

use Socket\Core\Db\Db;
use Socket\Core\Realtime\Outbox;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\Compiler;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\Parser;
use Socket\Core\Sql\Scope;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Support\Json;

/** Runs queries and changes to rows that are written in Postgres SQL, on MySQL. */
final class Script
{
    public function __construct(private Rows $rows) {}

    /** @return array{rows:list<array>,cols:array<string,string>,count:int} */
    public function run(array $node, ?Scope $scope = null): array
    {
        $scope ??= new Scope;
        $changes = fn (array $q) => in_array($q['k'], ['insert', 'update', 'delete'], true);
        if (isset($node['with']) && ($changes($node) || array_filter($node['with'], fn ($with) => $changes($with['q'])) !== [])) {
            // What changes rows runs first, one after the other, and its rows stand in for it
            $scope = new Scope($scope);
            foreach ($node['with'] as $with) {
                $query = $with['q'];
                if (! empty($node['recursive']) && ! $changes($query)) {
                    $query = ['k' => 'select', 'distinct' => false, 'items' => [['e' => ['k' => 'star'], 'as' => null]], 'from' => [['k' => 'table', 'schema' => null, 'name' => $with['name'], 'as' => null]],
                        'where' => null, 'group' => [], 'having' => null, 'order' => [], 'limit' => null, 'offset' => null, 'with' => [$with], 'recursive' => true];
                }
                $done = $this->run($query, $scope);
                $names = array_replace(array_keys($done['cols']), empty($node['recursive']) ? $with['columns'] ?? [] : []);
                $scope->vars['with '.$with['name']] = [
                    'type' => 'with', 'cols' => array_combine($names, array_values($done['cols'])),
                    'rows' => array_map(fn ($row) => array_combine($names, array_values($row)), $done['rows']),
                ];
            }
            unset($node['with'], $node['recursive']);
        }

        return match ($node['k']) {
            'select', 'set', 'values' => $this->select($node, $scope),
            'insert' => $this->insert($node, $scope),
            'update' => $this->update($node, $scope),
            'delete' => $this->delete($node, $scope),
            'explain' => $this->explain($node, $scope),
            'nothing' => ['rows' => [], 'cols' => [], 'count' => 0],
            default => $this->schema($node),
        };
    }

    private function schema(array $node): array
    {
        if ($this->rows->schema === null) {
            throw SqlError::unsupported('Changing the schema inside a function');
        }
        ($this->rows->schema)($node);

        return ['rows' => [], 'cols' => [], 'count' => 0];
    }

    private function select(array $node, Scope $scope): array
    {
        if ($node['k'] === 'select' && $node['from'] === [] && $node['where'] === null && $node['items'] !== []
            && array_filter($node['items'], fn ($item) => ! $this->isEffect($item['e'])) === []) {
            $row = $types = [];
            foreach ($node['items'] as $item) {
                $done = $this->effect($item['e'], $scope);
                $base = $name = $item['as'] ?? $item['e']['name'];
                for ($n = 1; isset($types[$name]); $n++) {
                    $name = "{$base}_{$n}";
                }
                $row[$name] = $done['value'];
                $types[$name] = $done['type'];
            }

            return ['rows' => [$row], 'cols' => $types, 'count' => 1];
        }
        if ($node['k'] === 'select' && count($node['items']) === 1 && $this->isEffect($node['items'][0]['e'])) {
            return $this->effectPerRow($node, $scope);
        }
        $compiler = $this->rows->compiler();
        $query = $compiler->select($node, $scope);
        [$sql, $params] = $compiler->binds->finish($query['sql']);
        $rows = $this->rows->db->all($sql, $params);

        return ['rows' => $rows, 'cols' => $query['cols'], 'count' => count($rows)];
    }

    /** `select cron.unschedule(jobid) from cron.job where …`: the rows are found first, then it is done for each */
    private function effectPerRow(array $node, Scope $scope): array
    {
        ['e' => $call, 'as' => $as] = $node['items'][0];
        $given = [...$call['args'], ...array_values($call['named'] ?? [])];
        $items = array_map(fn ($index, $e) => ['e' => $e, 'as' => "a{$index}"], array_keys($given), $given);
        $found = $this->select(['items' => $items ?: [['e' => ['k' => 'lit', 'type' => 'int', 'v' => '1'], 'as' => 'a0']]] + $node, $scope);
        $name = $as ?? $call['name'];
        $rows = [];
        $type = 'text';
        foreach ($found['rows'] as $row) {
            $values = array_values($row);
            $args = array_slice($values, 0, count($call['args']));
            $named = array_combine(array_keys($call['named'] ?? []), array_slice($values, count($call['args']), count($call['named'] ?? [])));
            $done = $this->act($call, $args, $named);
            $rows[] = [$name => $done['value']];
            $type = $done['type'];
        }

        return ['rows' => $rows, 'cols' => [$name => $type], 'count' => count($rows)];
    }

    /** How the database will go about a query, in the words of Postgres */
    private function explain(array $node, Scope $scope): array
    {
        $lines = ['Result  (cost=0.00..0.01 rows=1 width=0)'];
        if (in_array($node['q']['k'], ['select', 'values', 'set'], true)) {
            $compiler = $this->rows->compiler();
            [$sql, $params] = $compiler->binds->finish($compiler->select($node['q'], $scope)['sql']);
            $prefix = $this->rows->project->config['prefix'];
            $lines = [];
            foreach ($this->rows->db->all("explain {$sql}", $params) as $step) {
                $rows = (int) ($step['rows'] ?? 0);
                $name = str_starts_with((string) ($step['table'] ?? ''), $prefix) ? str_replace('__', '.', substr($step['table'], strlen($prefix))) : ($step['table'] ?? null);
                $what = $name === null ? 'Result' : (($step['key'] ?? null) !== null && $step['type'] !== 'ALL' ? "Index Scan using {$step['key']} on {$name}" : "Seq Scan on {$name}");
                $lines[] = ($lines === [] ? '' : str_repeat('      ', count($lines) - 1).'  ->  ').sprintf('%s  (cost=0.00..%.2f rows=%d width=0)', $what, max(0.01, $rows * 0.01), $rows);
            }
            if ($node['analyze']) {
                $began = hrtime(true);
                $this->select($node['q'], $scope);
                $lines[] = sprintf('Execution Time: %.3f ms', (hrtime(true) - $began) / 1e6);
            }
        } elseif ($node['analyze']) {
            throw SqlError::unsupported('EXPLAIN ANALYZE of a query that changes something');
        }

        return ['rows' => array_map(fn ($line) => ['QUERY PLAN' => $line], $lines), 'cols' => ['QUERY PLAN' => 'text'], 'count' => count($lines)];
    }

    private function find(array $node): array
    {
        $table = $this->rows->project->catalog()->find($node['schema'], $node['name']);
        if ($table === null) {
            throw new SqlError('relation "'.($node['schema'] === null ? '' : $node['schema'].'.').$node['name'].'" does not exist', '42P01');
        }

        return $table;
    }

    // ------------------------------------------------------------------ insert

    private function insert(array $node, Scope $scope): array
    {
        $table = $this->find($node);
        $names = $node['columns'] ?? array_keys($table['columns']);
        foreach ($names as $name) {
            if (! isset($table['columns'][$name])) {
                throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" does not exist", '42703');
            }
        }
        $catalog = $this->rows->project->catalog();
        $rows = [];
        if ($node['q'] === null) {
            $rows[] = [];
        } elseif ($node['q']['k'] === 'values' && ! isset($node['q']['with'])) {
            foreach ($node['q']['rows'] as $values) {
                if (count($values) > count($names) || ($node['columns'] !== null && count($values) < count($names))) {
                    throw new SqlError(count($values) > count($names) ? 'INSERT has more expressions than target columns' : 'INSERT has more target columns than expressions', '42601');
                }
                $row = [];
                foreach ($values as $index => $value) {
                    if ($value['k'] === 'default') {
                        continue;
                    }
                    $row[$names[$index]] = $this->rows->evaluateNode($value, $table['columns'][$names[$index]]['type'], $scope);
                }
                $rows[] = $row;
            }
        } else {
            $result = $this->select($node['q'], $scope);
            $types = array_values($result['cols']);
            if (count($types) > count($names) || ($node['columns'] !== null && count($types) !== count($names))) {
                throw new SqlError('INSERT has more expressions than target columns', '42601');
            }
            foreach ($result['rows'] as $source) {
                $row = [];
                foreach ($types === [] ? [] : array_values($source) as $index => $value) {
                    $type = $table['columns'][$names[$index]]['type'];
                    $row[$names[$index]] = $value === null || Types::kind($type) === Types::kind($types[$index]) && $catalog->enumOf($type) === null
                        ? $value : Values::fromText(Values::toText($value, $types[$index]), $type, $catalog->enumOf($type));
                }
                $rows[] = $row;
            }
        }
        $conflict = null;
        if ($node['conflict'] !== null) {
            $columns = $node['conflict']['columns'];
            if ($node['conflict']['constraint'] !== null) {
                foreach ([['name' => $table['name'].'_pkey', 'columns' => $table['pk']], ...$table['unique']] as $unique) {
                    if ($unique['name'] === $node['conflict']['constraint']) {
                        $columns = $unique['columns'];
                    }
                }
                $columns ?? throw new SqlError("constraint \"{$node['conflict']['constraint']}\" for table \"{$table['name']}\" does not exist", '42704');
            }
            $conflict = ['columns' => $columns, 'set' => $node['conflict']['set'] === null ? null
                : fn (array $row, array $key) => $this->conflictValues($node, $table, $row, $key, $scope),
                'changes' => array_column($node['conflict']['set'] ?? [], 0)];
        }
        $done = $this->rows->insert($table, $rows, $conflict, true, $node['returning'] !== null);
        $keys = array_column(array_filter($done, fn ($item) => $item['did'] !== 'skip'), 'key');

        return $this->answer($node, $table, $keys, $scope);
    }

    private function conflictValues(array $node, array $table, array $row, array $key, Scope $outer): ?array
    {
        $types = array_map(fn ($column) => $column['type'], $table['columns']);
        $scope = new Scope($outer);
        $scope->vars['excluded'] = ['type' => 'record', 'record' => $row, 'types' => $types];
        $there = $this->rows->read($table, $key);
        $scope->vars[$node['as'] ?? $table['name']] = ['type' => 'record', 'record' => $there, 'types' => $types];
        $inside = new Scope($scope);
        foreach ($types as $name => $type) {
            $inside->vars[$name] = ['type' => $type, 'value' => $there[$name] ?? null];
        }
        if ($node['conflict']['where'] !== null && ! $this->rows->evaluateNode($node['conflict']['where'], 'boolean', $inside)) {
            return null;
        }
        $set = [];
        foreach ($node['conflict']['set'] as [$name, $value]) {
            $column = $table['columns'][$name] ?? throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" does not exist", '42703');
            $set[$name] = $value['k'] === 'default' ? ($column['default'] === null ? null : $this->rows->evaluate($column['default'], $column['type']))
                : $this->rows->evaluateNode($value, $column['type'], $inside);
        }

        return $set;
    }

    // ------------------------------------------------------------------ update, delete

    private function update(array $node, Scope $outer): array
    {
        $table = $this->find($node);
        $this->rows->mayOrFail($table, 'update', array_column($node['set'], 0));
        [$compiler, $scope, $from, $alias] = $this->around($node, $table, $outer);
        $list = [];
        $names = [];
        foreach ($node['set'] as [$name, $value]) {
            $column = $table['columns'][$name] ?? throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" does not exist", '42703');
            if ($value['k'] === 'default') {
                $x = $compiler->value($column['default'] === null ? null : $this->rows->evaluate($column['default'], $column['type']), $column['type']);
            } else {
                $x = $compiler->expr($value, $scope);
                $x = in_array($x->kind(), ['unknown', 'null'], true) || $x->kind() === Types::kind($column['type']) ? $compiler->as($x, $column['type']) : $compiler->cast($x, $column['type']);
            }
            $names[] = $name;
            $list[] = "{$x->sql} as \"s".count($list).'"';
        }
        $rows = $this->matching($compiler, $scope, $node, $table, $from, $alias, 'update', $list);
        $changes = [];
        foreach ($rows as $row) {
            $key = $this->keyOf($table, $row);
            $id = Json::encode(array_map(strval(...), array_values($key)));
            // A row that several rows of FROM match is changed once
            $changes[$id] ??= [$key, array_combine($names, array_map(fn ($i) => $this->fit($row["s{$i}"], $table['columns'][$names[$i]]['type']), array_keys($names)))];
        }
        $keys = $this->rows->apply($table, array_values($changes), self::looks($node));

        return $this->answer($node, $table, $keys, $outer);
    }

    /** Whether a change looks at the rows that are there, which takes the right to see them */
    private static function looks(array $node): bool
    {
        return $node['returning'] !== null || $node['from'] !== [] || self::reads([$node['where'], $node['set'] ?? null]);
    }

    /** Whether an expression looks at a column */
    private static function reads(mixed $node): bool
    {
        if (! is_array($node)) {
            return false;
        }
        if (in_array($node['k'] ?? null, ['col', 'star', 'expand'], true)) {
            return true;
        }
        foreach ($node as $part) {
            if (self::reads($part)) {
                return true;
            }
        }

        return false;
    }

    private function fit(mixed $value, string $type): mixed
    {
        return $value === null ? null : Values::fromText(Values::toText($value, $type), $type, $this->rows->project->catalog()->enumOf($type));
    }

    private function delete(array $node, Scope $outer): array
    {
        $table = $this->find($node);
        $this->rows->mayOrFail($table, 'delete');
        [$compiler, $scope, $from, $alias] = $this->around($node, $table, $outer);
        $rows = $this->matching($compiler, $scope, $node, $table, $from, $alias, 'delete', []);
        $keys = array_values(array_map(fn ($row) => $this->keyOf($table, $row), $rows));
        if ($keys === []) {
            return $this->answer($node, $table, [], $outer);
        }
        $answer = null;
        $gone = 0;
        foreach (array_chunk($keys, 500) as $chunk) {
            $done = $this->rows->delete($table, function (Compiler $compiler) use ($table, $chunk) {
                [$where, $params] = $this->rows->whereKeys($table, $chunk, 't');
                foreach ($params as $value) {
                    $where = preg_replace('/\?/', $compiler->binds->add($value), $where, 1);
                }

                return $where;
            }, function (array $keys) use (&$answer, $node, $table, $outer) {
                $part = $this->answer($node, $table, $keys, $outer);
                $answer = $answer === null ? $part : ['rows' => [...$answer['rows'], ...$part['rows']]] + $answer;
            });
            $gone += count($done);
        }

        return ['count' => $gone] + ($answer ?? ['rows' => [], 'cols' => []]);
    }

    /** @return array{0:Compiler,1:Scope,2:list<string>,3:string} */
    private function around(array $node, array $table, Scope $outer): array
    {
        $compiler = $this->rows->compiler();
        $alias = $node['as'] ?? $table['name'];
        $scope = $compiler->rowScope($table, $alias, $outer, asked: true);
        $from = [Db::quote($table['phys']).' as '.Db::quote($alias)];
        foreach ($node['from'] as $item) {
            $from[] = $compiler->from($item, $scope);
        }

        return [$compiler, $scope, $from, $alias];
    }

    private function matching(Compiler $compiler, Scope $scope, array $node, array $table, array $from, string $alias, string $action, array $list): array
    {
        foreach (Catalog::key($table) as $index => $name) {
            $list[] = Db::quote($alias).'.'.Db::quote($name)." as \"k{$index}\"";
        }
        $where = array_filter([
            $node['where'] === null ? null : $compiler->condition($node['where'], $scope),
            $compiler->policy($table, $action, $alias),
            self::looks($node) ? $compiler->policy($table, 'select', $alias) : null,
        ], fn ($condition) => $condition !== null);
        [$sql, $params] = $compiler->binds->finish('select '.implode(', ', $list).' from '.implode(', ', $from)
            .($where === [] ? '' : ' where '.implode(' and ', $where)).($this->rows->db->inTransaction() ? ' for update' : ''));

        return $this->rows->db->all($sql, $params);
    }

    private function keyOf(array $table, array $row): array
    {
        $key = [];
        foreach (Catalog::key($table) as $index => $name) {
            $key[$name] = $row["k{$index}"];
        }

        return $key;
    }

    private function answer(array $node, array $table, array $keys, Scope $outer): array
    {
        if ($node['returning'] === null) {
            return ['rows' => [], 'cols' => [], 'count' => count($keys)];
        }
        $alias = $node['as'] ?? $table['name'];
        $compiler = $this->rows->compiler();
        $scope = $compiler->rowScope($table, $alias, $outer);
        $query = ['k' => 'select', 'distinct' => false, 'items' => $node['returning'], 'from' => [['k' => 'table', 'schema' => $table['schema'], 'name' => $table['name'], 'as' => $alias]],
            'where' => null, 'group' => [], 'having' => null, 'order' => [], 'limit' => null, 'offset' => null];
        $rows = [];
        $columns = $compiler->select($query, $outer)['cols'];
        foreach ($keys as $key) {
            $compiler = $this->rows->compiler();
            $where = null;
            foreach ($key as $name => $value) {
                $scope->vars["\0{$name}"] = ['type' => 'x', 'value' => $value];
                $test = ['k' => 'bin', 'op' => '=', 'l' => ['k' => 'col', 'p' => [$alias, $name]], 'r' => ['k' => 'lit', 'type' => 'unknown', 'v' => (string) $value]];
                $where = $where === null ? $test : ['k' => 'bin', 'op' => 'and', 'l' => $where, 'r' => $test];
            }
            if (isset($key[Catalog::ROWID])) {
                throw SqlError::unsupported('RETURNING from a table without a primary key');
            }
            [$sql, $params] = $compiler->binds->finish($compiler->select(['where' => $where] + $query, $outer)['sql']);
            $row = $this->rows->db->one($sql, $params);
            if ($row !== null) {
                $rows[] = $row;
            }
        }

        return ['rows' => $rows, 'cols' => $columns, 'count' => count($keys)];
    }

    // ------------------------------------------------------------------ functions that do something

    /** @return ?array{value:mixed,type:string} null when it is an ordinary expression */
    private const EFFECTS = [
        'realtime.send', 'realtime.broadcast_changes', 'cron.schedule', 'cron.unschedule', 'cron.alter_job', 'setval', 'nextval', 'pg_notify', 'pg_sleep',
        'set_config', 'net.http_post', 'net.http_get', 'net.http_delete', 'pg_advisory_xact_lock', 'vault.create_secret', 'vault.update_secret',
    ];

    private static function effectName(array $node): ?string
    {
        return $node['k'] !== 'func' ? null : ($node['schema'] !== null && $node['schema'] !== 'pg_catalog' ? $node['schema'].'.' : '').$node['name'];
    }

    public function isEffect(array $node): bool
    {
        return in_array(self::effectName($node), self::EFFECTS, true);
    }

    public function effect(array $node, Scope $scope): ?array
    {
        if (! $this->isEffect($node)) {
            return null;
        }

        return $this->act($node, array_map(fn ($arg) => $this->value($arg, $scope), $node['args']), array_map(fn ($arg) => $this->value($arg, $scope), $node['named'] ?? []));
    }

    /** @return array{value:mixed,type:string} */
    private function act(array $node, array $args, array $named): array
    {
        $name = self::effectName($node);
        $get = fn (int $index, string $key, mixed $default = null) => $args[$index] ?? $named[$key] ?? $default;
        $sql = $this->rows->project->sql(...);
        $db = $this->rows->db;
        if ($this->rows->enforced() && ! in_array($name, ['pg_notify', 'set_config'], true)) {
            throw new SqlError("permission denied for function {$node['name']}", '42501');
        }
        switch ($name) {
            case 'pg_notify':
            case 'pg_sleep':
            case 'pg_advisory_xact_lock':
                return ['value' => null, 'type' => 'text'];
            case 'set_config':
                $value = $get(1, 'new_value');
                $setting = strtolower((string) $get(0, 'setting_name'));
                if ($setting === 'role' || str_starts_with($setting, 'request.')) {
                    // Who asks is settled when a request comes in. Only an SQL script of the owner's may say otherwise.
                    ($this->rows->session ?? throw SqlError::unsupported("Changing {$setting} inside a function"))($setting, $value === null ? null : (string) $value, (bool) $get(2, 'is_local', 0));
                } else {
                    $this->rows->caller->live[$setting] = $value === null ? '' : (string) $value;
                }

                return ['value' => $value === null ? null : (string) $value, 'type' => 'text'];
            case 'realtime.send':
                (new Outbox($this->rows->project))->message((string) $get(2, 'topic'), (string) $get(1, 'event'), $get(0, 'payload', '{}'), (bool) $get(3, 'private', 1), null, true);

                return ['value' => null, 'type' => 'text'];
            case 'realtime.broadcast_changes':
                $payload = Json::encode(['schema' => $get(4, 'table_schema'), 'table' => $get(3, 'table_name'), 'operation' => $get(2, 'operation'), 'record' => json_decode($get(5, 'new') ?? 'null'), 'old_record' => json_decode($get(6, 'old') ?? 'null')]);
                (new Outbox($this->rows->project))->message((string) $get(0, 'topic_name'), (string) $get(1, 'event_name'), $payload, true, null, true);

                return ['value' => null, 'type' => 'text'];
            case 'cron.schedule':
                $short = count($args) === 2;
                $jobName = $short ? null : (string) $get(0, 'job_name');
                $line = (string) ($short ? $args[0] : $get(1, 'schedule'));
                $command = (string) ($short ? $args[1] : $get(2, 'command'));
                \Socket\Core\Jobs\CronLine::parse($line);
                foreach (Lexer::statements($command) as $statement) {
                    Parser::statement($statement);
                }
                if ($jobName !== null) {
                    $db->run($sql('delete from {cron.job} where jobname = ?'), [$jobName]);
                }
                $db->run($sql('insert into {cron.job} (jobname, schedule, command, active) values (?, ?, ?, 1)'), [$jobName, $line, $command]);

                return ['value' => (int) $db->pdo->lastInsertId(), 'type' => 'bigint'];
            case 'cron.unschedule':
                $which = $get(0, 'job_name');
                $done = $db->exec($sql(is_int($which) ? 'delete from {cron.job} where jobid = ?' : 'delete from {cron.job} where jobname = ?'), [$which]);
                if ($done === 0) {
                    throw new SqlError("could not find valid entry for job '{$which}'", 'XX000');
                }

                return ['value' => 1, 'type' => 'boolean'];
            case 'cron.alter_job':
                $id = (int) $get(0, 'job_id');
                $change = [];
                foreach (['schedule', 'command', 'database', 'username', 'active'] as $at => $part) {
                    $value = $get($at + 1, $part);
                    if ($value === null || in_array($part, ['database', 'username'], true)) {
                        continue;
                    }
                    if ($part === 'schedule') {
                        \Socket\Core\Jobs\CronLine::parse((string) $value);
                    } elseif ($part === 'command') {
                        array_map(Parser::statement(...), Lexer::statements((string) $value));
                    }
                    $change[$part] = $part === 'active' ? (int) (bool) $value : (string) $value;
                }
                if ($db->value($sql('select count(*) from {cron.job} where jobid = ?'), [$id]) == 0) {
                    throw new SqlError("Job {$id} does not exist or you don't own it", 'XX000');
                }
                foreach ($change as $part => $value) {
                    $db->run($sql("update {cron.job} set {$part} = ? where jobid = ?"), [$value, $id]);
                }

                return ['value' => null, 'type' => 'text'];
            case 'vault.create_secret':
                $id = (new \Socket\Core\Support\Vault($this->rows->project))->create((string) $get(0, 'new_secret'), $get(1, 'new_name'), (string) $get(2, 'new_description', ''));

                return ['value' => $id, 'type' => 'uuid'];
            case 'vault.update_secret':
                (new \Socket\Core\Support\Vault($this->rows->project))->update((string) $get(0, 'secret_id'), $get(1, 'new_secret'), $get(2, 'new_name'), $get(3, 'new_description'));

                return ['value' => null, 'type' => 'text'];
            case 'setval':
                $this->schema(['k' => 'setval', 'sequence' => (string) $args[0], 'value' => (int) $args[1], 'called' => (bool) ($args[2] ?? 1)]);

                return ['value' => $args[1], 'type' => 'bigint'];
            case 'nextval':
                $sequence = str_replace('"', '', (string) $args[0]);
                $sequence = str_contains($sequence, '.') ? $sequence : "public.{$sequence}";
                if ($db->exec($sql('update {socket.sequences} set value = last_insert_id(value + 1) where name = ?'), [$sequence]) === 0) {
                    throw new SqlError("relation \"{$sequence}\" does not exist", '42P01');
                }

                return ['value' => (int) $db->pdo->lastInsertId(), 'type' => 'bigint'];
            case 'net.http_post':
            case 'net.http_get':
            case 'net.http_delete':
                $post = $name === 'net.http_post';
                $this->rows->project->queued = true;
                $db->run($sql('insert into {net.http_request_queue} (method, url, headers, body, timeout_milliseconds, created_at, tries) values (?, ?, ?, ?, ?, ?, 0)'), [
                    strtoupper(substr($name, 9)), (string) $get(0, 'url'), $get($post ? 3 : 2, 'headers', '{}') ?? '{}', $post ? $get(1, 'body', '{}') : null,
                    (int) ($get($post ? 4 : 3, 'timeout_milliseconds') ?? 5000), $this->rows->now(),
                ]);

                return ['value' => (int) $db->pdo->lastInsertId(), 'type' => 'bigint'];
        }
        throw SqlError::unsupported("{$name}() here");
    }

    private function value(array $node, Scope $scope): mixed
    {
        if ($node['k'] === 'lit') {
            return $node['type'] === 'int' ? (int) $node['v'] : ($node['type'] === 'bool' ? (int) $node['v'] : $node['v']);
        }
        $compiler = $this->rows->compiler();
        $x = $compiler->settle($compiler->expr($node, $scope));
        [$sql, $params] = $compiler->binds->finish("select {$x->sql}");

        return $this->rows->db->value($sql, $params);
    }
}
