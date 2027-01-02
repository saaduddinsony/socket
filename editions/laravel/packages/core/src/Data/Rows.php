<?php

namespace Socket\Core\Data;

use Socket\Core\Caller;
use Socket\Core\Db\Bytes;
use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;
use Socket\Core\Pl\Runner;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\Compiler;
use Socket\Core\Sql\Parser;
use Socket\Core\Sql\Scope;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Sql\Unsupported;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;
use Socket\Core\Support\Vault;

/**
 * Writes rows on MySQL the way Postgres would: defaults, triggers, policies and the outbox that
 * realtime reads. Everything that changes a row goes through here, whether the Data API, a
 * function or an SQL script asked for it.
 *
 * Rows are arrays of column => value as the database holds it.
 */
final class Rows
{
    private const CHUNK = 200;

    public readonly Db $db;

    private string $now;

    public function __construct(
        public readonly Project $project,
        public readonly Caller $caller,
        /** False while code runs with its owner's rights */
        public readonly bool $enforce = true,
        ?string $now = null,
        public readonly int $depth = 0,
        /** Runs statements that change the schema. Only an SQL script of the owner's has one. */
        public readonly ?\Closure $schema = null,
        /** Changes who the rest of an SQL script runs as */
        public readonly ?\Closure $session = null,
        /** No trigger runs: the rows come from another install, where they all did */
        private readonly bool $quiet = false,
    ) {
        $this->db = $project->db;
        $this->now = $now ?? Time::now();
    }

    public function now(): string
    {
        return $this->now;
    }

    public function enforced(): bool
    {
        return $this->enforce && ! $this->caller->isService();
    }

    public function compiler(): Compiler
    {
        $compiler = new Compiler($this->project->catalog(), $this->db, $this->caller, $this->enforce);
        $compiler->setNow($this->now);
        $compiler->secrets = $this->project->db->veiled ? null : fn () => (new Vault($this->project))->all();
        $compiler->callFunction = fn (array $function, array $values) => (new Runner($this))->callValue($compiler, $function, $values);
        $compiler->callRows = fn (array $function, array $values) => (new Runner($this))->callRows($compiler, $function, $values);

        return $compiler;
    }

    /** The same rights as the owner of the project */
    public function asOwner(): self
    {
        return new self($this->project, $this->caller, false, $this->now, $this->depth, $this->schema);
    }

    public function deeper(bool $enforce): self
    {
        if ($this->depth >= 24) {
            throw new SqlError('stack depth limit exceeded', '54001', hint: 'A trigger or a function keeps calling itself.');
        }

        return new self($this->project, $this->caller, $enforce, $this->now, $this->depth + 1, $this->schema);
    }

    private function key(array $table): string
    {
        return $table['schema'].'.'.$table['name'];
    }

    /** @param  ?list<string>  $columns  the columns that are written, where the right can be on single columns */
    public function mayOrFail(array $table, string $privilege, ?array $columns = null): void
    {
        if (! $this->enforced()) {
            return;
        }
        $may = $this->project->catalog()->grantedColumns($this->key($table), $this->caller->role, $privilege);
        if ($may !== null && ($may === [] || ($columns !== null && array_diff($columns, $may) !== []))) {
            throw new SqlError("permission denied for ".($table['kind'] === 'view' ? 'view' : 'table')." {$table['name']}", '42501');
        }
        if ($table['kind'] === 'view') {
            throw new SqlError("cannot change the view \"{$table['name']}\"", '55000');
        }
    }

    private function watched(array $table): bool
    {
        return in_array($this->key($table), $this->project->catalog()->publication, true);
    }

    /** @return list<array> the triggers of a table for one moment, in name order */
    private function triggers(array $table, string $timing, string $event, string $each): array
    {
        if ($this->quiet) {
            return [];
        }
        $found = array_filter(
            $this->project->catalog()->triggers[$this->key($table)] ?? [],
            fn ($trigger) => $trigger['timing'] === $timing && $trigger['each'] === $each && in_array($event, $trigger['events'], true)
                && ($trigger['enabled'] ?? true) && ($trigger['off'] ?? null) === null,
        );
        usort($found, fn ($a, $b) => strcmp($a['name'], $b['name']));

        return $found;
    }

    private function fire(array $table, string $timing, string $event, ?array $new, ?array $old, array $changed = []): ?array
    {
        foreach ($this->triggers($table, $timing, $event, 'row') as $trigger) {
            if ($event === 'update' && $trigger['columns'] !== [] && array_intersect($trigger['columns'], $changed) === []) {
                continue;
            }
            $result = (new Runner($this))->trigger($trigger, $table, $event, $new, $old);
            if ($timing === 'before') {
                if ($result === null) {
                    return null;
                }
                if ($event !== 'delete') {
                    $new = $result;
                }
            }
        }

        return $event === 'delete' ? $old : $new;
    }

    private function fireStatement(array $table, string $timing, string $event): void
    {
        foreach ($this->triggers($table, $timing, $event, 'statement') as $trigger) {
            (new Runner($this))->trigger($trigger, $table, $event, null, null);
        }
    }

    // ------------------------------------------------------------------ insert

    /**
     * @param  list<array<string,mixed>>  $rows
     * @param  ?array{columns:?list<string>,set:null|'all'|\Closure,changes?:list<string>}  $conflict  set null leaves the row that is there alone
     * @param  bool  $anyId  an id that the database should give out may be given (an import)
     * @param  bool  $shown  the rows are given back, so they must be ones that the caller may see
     * @return list<array{key:array,did:string}>
     */
    public function insert(array $table, array $rows, ?array $conflict = null, bool $anyId = false, bool $shown = false): array
    {
        $given = array_keys(array_replace([], ...array_values($rows)));
        $this->mayOrFail($table, 'insert', $given);
        if ($conflict !== null && $conflict['set'] !== null) {
            $this->mayOrFail($table, 'update', $conflict['set'] === 'all' ? array_values(array_intersect($given, $conflict['given'] ?? $given)) : $conflict['changes'] ?? null);
        }
        $columns = $table['columns'];
        foreach ($rows as $row) {
            foreach ($row as $name => $value) {
                $column = $columns[$name] ?? throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" does not exist", '42703');
                if ($column['generated'] !== null || ($column['identity'] === 'always' && ! $anyId)) {
                    throw new SqlError("cannot insert a non-DEFAULT value into column \"{$name}\"", '428C9');
                }
            }
        }

        if ($conflict !== null) {
            // To look for a row with the same values is to read
            $conflict['shown'] = $shown = $shown || $conflict['columns'] !== null;
        }

        return $this->db->transaction(function () use ($table, $rows, $conflict, $shown) {
            $this->fireStatement($table, 'before', 'insert');
            $before = $this->triggers($table, 'before', 'insert', 'row') !== [];
            $after = $this->triggers($table, 'after', 'insert', 'row') !== [];
            $watched = $this->watched($table);
            $done = [];
            if (! $before && ! $after && ! $watched && $conflict === null && count($rows) > 1) {
                $done = $this->insertMany($table, $rows, $shown);
            } else {
                foreach ($rows as $row) {
                    $done[] = $this->insertOne($table, $row, $conflict, $after || $watched, $shown);
                }
            }
            $this->checkRows($table, 'insert', array_column(array_filter($done, fn ($item) => $item['did'] === 'insert'), 'key'));
            if ($shown) {
                $this->mustSee($table, array_column(array_filter($done, fn ($item) => $item['did'] !== 'skip'), 'key'));
            }
            $this->fireStatement($table, 'after', 'insert');

            return $done;
        });
    }

    private function insertOne(array $table, array $row, ?array $conflict, bool $watch, bool $shown): array
    {
        $row = $this->complete($table, $row);
        if ($this->triggers($table, 'before', 'insert', 'row') !== []) {
            $row = $this->fire($table, 'before', 'insert', $row + array_fill_keys(array_keys($table['columns']), null), null);
            if ($row === null) {
                return ['key' => [], 'did' => 'skip'];
            }
            foreach ($table['columns'] as $name => $column) {
                if ($column['generated'] !== null || ($column['identity'] !== null && ($row[$name] ?? null) === null)) {
                    unset($row[$name]);
                }
            }
        }
        $this->requireValues($table, $row);
        if ($conflict !== null && $conflict['columns'] !== null) {
            $there = $this->lockByValues($table, $conflict['columns'], $row);
            if ($there !== null) {
                return $this->onConflict($table, $row, $there, $conflict);
            }
        }
        try {
            $key = $this->db->transaction(fn () => $this->write($table, $row));
        } catch (DbError $error) {
            $error = $this->told($error, $table, 'insert', [$row], $shown);
            if ($error->sqlstate !== '23505' || $conflict === null) {
                throw $error;
            }
            // Somebody wrote the same row in the meantime, or any unique value will do
            if ($conflict['columns'] === null) {
                return ['key' => [], 'did' => 'skip'];
            }
            $there = $this->lockByValues($table, $conflict['columns'], $row);
            if ($there === null) {
                throw $error;
            }

            return $this->onConflict($table, $row, $there, $conflict);
        }
        if ($watch) {
            $new = $this->read($table, $key);
            $this->fire($table, 'after', 'insert', $new, null);
            $this->announce($table, 'INSERT', $new, null);
        }

        return ['key' => $key, 'did' => 'insert'];
    }

    /**
     * A row that meets one that is there is not written, but it must be one the caller may write.
     * Otherwise the answer would tell what is in rows that they cannot see.
     */
    private function mayWrite(array $table, array $row, string $action = 'insert'): bool
    {
        if (! $this->enforced()) {
            return true;
        }
        $scope = new Scope;
        $types = array_map(fn ($column) => $column['type'], $table['columns']);
        $scope->vars[$table['name']] = ['type' => 'record', 'record' => $row, 'types' => $types];
        $inside = new Scope($scope);
        foreach ($types as $name => $type) {
            $inside->vars[$name] = ['type' => $type, 'value' => $row[$name] ?? null];
        }
        $may = false;
        foreach ($this->project->catalog()->policiesFor($this->key($table), $action, $this->caller->role) as $policy) {
            $text = $action === 'select' ? $policy['using'] : $policy['check'] ?? $policy['using'];
            if ($text === null) {
                continue;
            }
            try {
                $holds = (bool) $this->evaluateNode(Parser::expression($text), 'boolean', $inside);
            } catch (Unsupported) {
                $holds = false;
            }
            if (! ($policy['permissive'] ?? true)) {
                if (! $holds) {
                    return false;
                }
            } else {
                $may = $may || $holds;
            }
        }

        return $may;
    }

    /**
     * What the caller hears when the database refuses a row. Postgres looks at the rules first, and MySQL at its
     * keys. So a row that no rule allows is refused for that alone: the other answer would tell of rows that are hidden.
     *
     * @param  list<array<string,mixed>>  $rows  as they would have been
     */
    private function told(DbError $error, array $table, string $action, array $rows, bool $shown): SqlError|DbError
    {
        if (! in_array($error->sqlstate, ['23505', '23503', '23514'], true)) {
            return $error;
        }
        foreach ($this->enforced() ? $rows : [] as $row) {
            try {
                $may = $this->mayWrite($table, $row, $action) && (! $shown || $this->mayWrite($table, $row, 'select'));
            } catch (SqlError|DbError) {
                $may = false;
            }
            if (! $may) {
                return new SqlError("new row violates row-level security policy for table \"{$table['name']}\"", '42501');
            }
        }

        return $this->named($error, $table, count($rows) === 1 ? $rows[0] : null);
    }

    /** The error in Postgres's words, with the names that the table's keys have here. Values are only for who passes the rules. */
    private function named(DbError $error, array $table, ?array $row): DbError
    {
        $name = preg_match('/constraint "(.+)"$/', $error->getMessage(), $m) === 1 ? $m[1] : null;
        $values = fn (array $columns) => $row === null || $this->enforced() ? null : 'Key ('.implode(', ', $columns).')=('.implode(', ', array_map(fn ($one) => isset($row[$one]) ? self::text(Values::toPhp($row[$one], $table['columns'][$one]['type'])) : 'null', $columns)).')';
        if ($error->sqlstate === '23505' && $name !== null) {
            $columns = $name === 'PRIMARY' ? $table['pk'] : null;
            foreach ([...$table['unique'], ...$table['indexes']] as $one) {
                $columns ??= $one['name'] === $name ? array_map(fn ($column) => is_array($column) ? $column['name'] ?? '' : $column, $one['columns']) : null;
            }
            $known = $columns !== null && ! in_array('', $columns, true) ? $values($columns) : null;

            return $error->with('duplicate key value violates unique constraint "'.($name === 'PRIMARY' ? "{$table['name']}_pkey" : $name).'"', $known === null ? null : "{$known} already exists.");
        }
        if ($error->sqlstate === '23503' && $name !== null) {
            foreach (str_starts_with($error->getMessage(), 'insert') ? [] : $this->project->catalog()->incoming($this->key($table)) as ['fk' => $one, 'from' => $from]) {
                if ($one['name'] === $name) {
                    return $error->with("update or delete on table \"{$table['name']}\" violates foreign key constraint \"{$name}\" on table \"{$from['name']}\"", ($values($one['refcols']) ?? 'Key')." is still referenced from table \"{$from['name']}\".");
                }
            }
            foreach (str_starts_with($error->getMessage(), 'insert') ? $table['fks'] : [] as $one) {
                if ($one['name'] === $name) {
                    return $error->with("insert or update on table \"{$table['name']}\" violates foreign key constraint \"{$name}\"", ($values($one['columns']) ?? 'Key')." is not present in table \"{$one['ref'][1]}\".");
                }
            }
        }

        return $error->sqlstate === '23514' && $name !== null ? $error->with("new row for relation \"{$table['name']}\" violates check constraint \"{$name}\"", null) : $error;
    }

    /** Whether a row with these values is one that the caller may see */
    public function maySee(array $table, array $row): bool
    {
        return $this->mayWrite($table, $row, 'select');
    }

    private function onConflict(array $table, array $row, array $key, array $conflict): array
    {
        if (! $this->mayWrite($table, $row) || $conflict['shown'] && ! $this->mayWrite($table, $row, 'select')) {
            throw new SqlError("new row violates row-level security policy for table \"{$table['name']}\"", '42501');
        }
        if ($conflict['set'] !== null && $this->enforced() && ($this->matching($table, [$key], 'update') === [] || $this->matching($table, [$key], 'select') === [])) {
            // Before anything about the row that is there can be learned
            throw new SqlError("new row violates row-level security policy (USING expression) for table \"{$table['name']}\"", '42501');
        }
        if ($conflict['set'] === null) {
            return ['key' => $key, 'did' => 'skip'];
        }
        if ($conflict['set'] === 'all') {
            $set = array_diff_key($row, array_flip($conflict['columns']));
            foreach ($set as $name => $value) {
                if (! array_key_exists($name, $row) || ($conflict['given'] ?? null) !== null && ! in_array($name, $conflict['given'], true)) {
                    unset($set[$name]);
                }
            }
        } else {
            $set = $conflict['set']($row, $key);
            if ($set === null) {
                return ['key' => $key, 'did' => 'skip'];
            }
        }
        if ($set !== []) {
            // The row must be one the caller may change, and Postgres says so out loud here
            $changed = $this->updateKeys($table, [$key], $set, true, $conflict['shown']);
            $key = $changed[0] ?? $key;
        }

        return ['key' => $key, 'did' => 'update'];
    }

    /** The key of the row that already holds these values, held until the transaction ends */
    private function lockByValues(array $table, array $columns, array $row): ?array
    {
        $where = [];
        $params = [];
        foreach ($columns as $column) {
            if (! isset($table['columns'][$column])) {
                throw new SqlError("column \"{$column}\" does not exist", '42703');
            }
            if (! isset($row[$column])) {
                return null;
            }
            $where[] = Db::quote($column).' = ?';
            $params[] = $row[$column];
        }
        $this->uniqueOrFail($table, $columns);
        $list = implode(', ', array_map(Db::quote(...), Catalog::key($table)));

        return $this->db->one("select {$list} from ".Db::quote($table['phys']).' where '.implode(' and ', $where).' for update', $params);
    }

    private function uniqueOrFail(array $table, array $columns): void
    {
        $wanted = $columns;
        sort($wanted);
        $sets = [$table['pk']];
        foreach ($table['unique'] as $unique) {
            $sets[] = $unique['columns'];
        }
        foreach ($table['indexes'] as $index) {
            if ($index['unique'] && ($index['where'] ?? null) === null) {
                $sets[] = array_column($index['columns'], 'name');
            }
        }
        foreach ($sets as $set) {
            sort($set);
            if ($set === $wanted) {
                return;
            }
        }
        throw new SqlError('there is no unique or exclusion constraint matching the ON CONFLICT specification', '42P10');
    }

    /** @return array<string,mixed> the key of the row */
    private function write(array $table, array $row): array
    {
        $names = array_keys($row);
        $list = implode(', ', array_map(Db::quote(...), $names));
        $marks = implode(', ', array_fill(0, count($names), '?'));
        $this->db->run('insert into '.Db::quote($table['phys'])." ({$list}) values ({$marks})", array_values($row));
        $key = [];
        foreach (Catalog::key($table) as $column) {
            $key[$column] = $row[$column] ?? $this->db->lastId();
        }

        return $key;
    }

    private function insertMany(array $table, array $rows, bool $shown): array
    {
        $done = [];
        foreach (array_chunk($rows, self::CHUNK, true) as $chunk) {
            $groups = [];
            foreach ($chunk as $place => $row) {
                $row = $this->complete($table, $row);
                $this->requireValues($table, $row);
                ksort($row);
                $groups[implode("\0", array_keys($row))][$place] = $row;
            }
            foreach ($groups as $group) {
                $names = array_keys(reset($group));
                if ($names === []) {
                    foreach ($group as $place => $row) {
                        $done[$place] = ['key' => $this->write($table, $row), 'did' => 'insert'];
                    }

                    continue;
                }
                $line = '('.implode(', ', array_fill(0, count($names), '?')).')';
                $params = [];
                foreach ($group as $row) {
                    array_push($params, ...array_values($row));
                }
                try {
                    $this->db->run('insert into '.Db::quote($table['phys']).' ('.implode(', ', array_map(fn ($one) => Db::quote($one), $names)).') values '
                        .implode(', ', array_fill(0, count($group), $line)), $params);
                } catch (DbError $error) {
                    throw $this->told($error, $table, 'insert', $group, $shown);
                }
                // The ids of one statement follow each other
                $first = $this->db->lastId();
                foreach (array_keys($group) as $index => $place) {
                    $key = [];
                    foreach (Catalog::key($table) as $column) {
                        $key[$column] = $group[$place][$column] ?? $first + $index;
                    }
                    $done[$place] = ['key' => $key, 'did' => 'insert'];
                }
            }
        }

        // In the order they came, also when they name different columns
        ksort($done);

        return $done;
    }

    /** Fills in the defaults of the columns a row leaves out */
    private function complete(array $table, array $row): array
    {
        foreach ($table['columns'] as $name => $column) {
            if (array_key_exists($name, $row)) {
                if ($row[$name] === null && $column['identity'] !== null) {
                    unset($row[$name]);
                }

                continue;
            }
            if ($column['default'] === null || $column['generated'] !== null) {
                continue;
            }
            $row[$name] = $this->evaluate($column['default'], $column['type']);
        }

        return $row;
    }

    private function requireValues(array $table, array $row): void
    {
        foreach ($table['columns'] as $name => $column) {
            if (! $column['nullable'] && ! isset($row[$name]) && $column['identity'] === null && $column['generated'] === null) {
                throw new SqlError("null value in column \"{$name}\" of relation \"{$table['name']}\" violates not-null constraint", '23502');
            }
        }
    }

    /** The value of an expression without columns, such as a default */
    public function evaluate(string $expression, string $type): mixed
    {
        static $parsed = [];
        $node = $parsed[$expression] ??= Parser::expression($expression);

        return $this->evaluateNode($node, $type, new Scope);
    }

    public function evaluateNode(array $node, string $type, Scope $scope): mixed
    {
        // The usual ones need no trip to the database
        $plain = $node;
        while ($plain['k'] === 'cast' && Types::kind($plain['type']) === Types::kind($type)) {
            $plain = $plain['e'];
        }
        $enum = $this->project->catalog()->enumOf($type);
        if ($plain['k'] === 'lit') {
            return match ($plain['type']) {
                'null' => null,
                'bool' => Types::kind($type) === 'bool' ? (int) $plain['v'] : Values::fromText($plain['v'] ? 'true' : 'false', $type, $enum),
                default => Values::fromText((string) $plain['v'], $type, $enum),
            };
        }
        if ($plain['k'] === 'func' && $plain['args'] === []) {
            $name = ($plain['schema'] ? $plain['schema'].'.' : '').$plain['name'];
            $kind = Types::kind($type);
            if (in_array($name, ['gen_random_uuid', 'uuid_generate_v4', 'extensions.uuid_generate_v4', 'extensions.gen_random_uuid'], true) && in_array($kind, ['uuid', 'text'], true)) {
                return Uuid::v4();
            }
            if ($name === 'now' && in_array($kind, ['ts', 'tstz'], true)) {
                return $this->now;
            }
            if ($name === 'auth.uid' && in_array($kind, ['uuid', 'text'], true)) {
                return $this->caller->id();
            }
        }
        $compiler = $this->compiler();
        $x = $compiler->cast($compiler->settle($compiler->expr($node, $scope)), $type);
        [$sql, $params] = $compiler->binds->finish("select {$x->sql}");

        return $this->db->value($sql, $params);
    }

    // ------------------------------------------------------------------ update

    /**
     * @param  \Closure(Compiler,Scope,string):?string  $where  gives the condition for the alias it is handed
     * @param  array<string,mixed>|\Closure(array):array  $set  values, or a function from the old row to values
     * @return list<array> the keys of the rows that changed
     */
    public function update(array $table, ?\Closure $where, array|\Closure $set, string $tail = '', bool $shown = false): array
    {
        $this->mayOrFail($table, 'update', is_array($set) ? array_keys($set) : null);
        if (is_array($set)) {
            $this->settable($table, $set);
        }

        return $this->db->transaction(function () use ($table, $where, $set, $tail, $shown) {
            $this->fireStatement($table, 'before', 'update');
            $keys = $this->lockKeys($table, 'update', $where, $tail, $shown);
            $changed = $this->updateKeys($table, $keys, $set, shown: $shown);
            if ($shown) {
                $this->mustSee($table, $changed);
            }
            $this->fireStatement($table, 'after', 'update');

            return $changed;
        });
    }

    /** Changes rows whose new values are already worked out. @param list<array{0:array,1:array}> $changes key and values */
    public function apply(array $table, array $changes, bool $shown = false): array
    {
        $this->mayOrFail($table, 'update');

        return $this->db->transaction(function () use ($table, $changes, $shown) {
            $this->fireStatement($table, 'before', 'update');
            $done = [];
            foreach ($changes as [$key, $set]) {
                $this->mayOrFail($table, 'update', array_keys($set));
                $this->settable($table, $set);
                array_push($done, ...$this->updateKeys($table, [$key], $set, shown: $shown));
            }
            if ($shown) {
                $this->mustSee($table, $done);
            }
            $this->fireStatement($table, 'after', 'update');

            return $done;
        });
    }

    private function settable(array $table, array $set): void
    {
        foreach (array_keys($set) as $name) {
            $column = $table['columns'][$name] ?? throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" does not exist", '42703');
            if ($column['generated'] !== null || $column['identity'] === 'always') {
                throw new SqlError("column \"{$name}\" can only be updated to DEFAULT", '428C9');
            }
        }
    }

    /** The rows a change will touch: the ones that match and that the caller may change, and read where the change looks at them */
    private function lockKeys(array $table, string $action, ?\Closure $where, string $tail, bool $shown): array
    {
        $compiler = $this->compiler();
        $scope = $compiler->rowScope($table, 't', asked: true);
        $conditions = array_filter([
            $where === null ? null : $where($compiler, $scope, 't'),
            $compiler->policy($table, $action, 't'),
            $shown ? $compiler->policy($table, 'select', 't') : null,
        ], fn ($condition) => $condition !== null);
        $list = implode(', ', array_map(fn ($column) => 't.'.Db::quote($column), Catalog::key($table)));
        [$sql, $params] = $compiler->binds->finish("select {$list} from ".Db::quote($table['phys']).' as t'
            .($conditions === [] ? '' : ' where '.implode(' and ', $conditions)).$tail.' for update');

        return $this->db->all($sql, $params);
    }

    /** @return list<array> */
    private function updateKeys(array $table, array $keys, array|\Closure $set, bool $loud = false, bool $shown = false): array
    {
        if ($keys === [] || $set === []) {
            return $keys;
        }
        if ($loud && $this->enforced()) {
            $allowed = $this->matching($table, $keys, 'update');
            if (count($allowed) !== count($keys)) {
                throw new SqlError("new row violates row-level security policy (USING expression) for table \"{$table['name']}\"", '42501');
            }
        }
        $before = $this->triggers($table, 'before', 'update', 'row') !== [];
        $watch = $this->triggers($table, 'after', 'update', 'row') !== [] || $this->watched($table);
        $changed = [];
        if (is_array($set) && ! $before && ! $watch) {
            $this->refuseNulls($table, $set);
            $assign = implode(', ', array_map(fn ($name) => Db::quote($name).' = ?', array_keys($set)));
            foreach (array_chunk($keys, self::CHUNK) as $chunk) {
                [$where, $params] = $this->whereKeys($table, $chunk);
                try {
                    $this->db->run('update '.Db::quote($table['phys'])." set {$assign} where {$where}", [...array_values($set), ...$params]);
                } catch (DbError $error) {
                    throw $this->told($error, $table, 'update', array_map(fn ($key) => array_replace($this->read($table, $key) ?? $key, $set), $this->enforced() || count($chunk) === 1 ? $chunk : []), $shown);
                }
            }
            foreach ($keys as $key) {
                $changed[] = array_intersect_key($set, $key) + $key;
            }
        } else {
            foreach ($keys as $key) {
                $old = $this->read($table, $key);
                if ($old === null) {
                    continue;
                }
                $values = is_array($set) ? $set : $set($old);
                if ($before) {
                    $new = $this->fire($table, 'before', 'update', array_replace($old, $values), $old, array_keys($values));
                    if ($new === null) {
                        continue;
                    }
                    $values = [];
                    foreach ($new as $name => $value) {
                        if (isset($table['columns'][$name]) && $table['columns'][$name]['generated'] === null && self::plain($value) !== self::plain($old[$name] ?? null)) {
                            $values[$name] = $value;
                        }
                    }
                }
                if ($values !== []) {
                    $this->refuseNulls($table, $values);
                    [$where, $params] = $this->whereKeys($table, [$key]);
                    $assign = implode(', ', array_map(fn ($name) => Db::quote($name).' = ?', array_keys($values)));
                    try {
                        $this->db->run('update '.Db::quote($table['phys'])." set {$assign} where {$where}", [...array_values($values), ...$params]);
                    } catch (DbError $error) {
                        throw $this->told($error, $table, 'update', [array_replace($old, $values)], $shown);
                    }
                }
                $next = array_intersect_key($values, $key) + $key;
                if ($watch) {
                    $new = $this->read($table, $next);
                    $this->fire($table, 'after', 'update', $new, $old, array_keys($values));
                    $this->announce($table, 'UPDATE', $new, $old);
                }
                $changed[] = $next;
            }
        }
        $this->checkRows($table, 'update', $changed);

        return $changed;
    }

    private static function text(mixed $value): string
    {
        return is_bool($value) ? ($value ? 't' : 'f') : (is_scalar($value) ? (string) $value : Json::encode($value));
    }

    private static function plain(mixed $value): ?string
    {
        return $value === null ? null : (string) $value;
    }

    private function refuseNulls(array $table, array $set): void
    {
        foreach ($set as $name => $value) {
            if ($value === null && ! $table['columns'][$name]['nullable']) {
                throw new SqlError("null value in column \"{$name}\" of relation \"{$table['name']}\" violates not-null constraint", '23502');
            }
        }
    }

    // ------------------------------------------------------------------ delete

    /**
     * @param  \Closure(Compiler,Scope,string):?string  $where
     * @param  ?\Closure(list<array>):void  $first  sees the keys while the rows are still there
     * @return list<array> the keys of the rows that are gone
     */
    public function delete(array $table, ?\Closure $where, ?\Closure $first = null, string $tail = '', bool $shown = false): array
    {
        $this->mayOrFail($table, 'delete');

        return $this->db->transaction(function () use ($table, $where, $first, $tail, $shown) {
            $this->fireStatement($table, 'before', 'delete');
            $keys = $this->lockKeys($table, 'delete', $where, $tail, $shown);
            $before = $this->triggers($table, 'before', 'delete', 'row') !== [];
            $watch = $this->triggers($table, 'after', 'delete', 'row') !== [] || $this->watched($table);
            $olds = [];
            if ($before || $watch) {
                foreach ($keys as $index => $key) {
                    $old = $this->read($table, $key);
                    if ($before && $this->fire($table, 'before', 'delete', null, $old) === null) {
                        unset($keys[$index]);

                        continue;
                    }
                    $olds[] = $old;
                }
                $keys = array_values($keys);
            }
            if ($first !== null) {
                $first($keys);
            }
            foreach (array_chunk($keys, self::CHUNK) as $chunk) {
                [$sql, $params] = $this->whereKeys($table, $chunk);
                try {
                    $this->db->run('delete from '.Db::quote($table['phys'])." where {$sql}", $params);
                } catch (DbError $error) {
                    throw $this->named($error, $table, count($chunk) === 1 ? $this->read($table, $chunk[0]) : null);
                }
            }
            if ($watch) {
                foreach ($olds as $old) {
                    $this->fire($table, 'after', 'delete', null, $old);
                    $this->announce($table, 'DELETE', null, $old);
                }
            }
            $this->fireStatement($table, 'after', 'delete');

            return $keys;
        });
    }

    // ------------------------------------------------------------------ keys

    /** @return array{0:string,1:list<mixed>} */
    public function whereKeys(array $table, array $keys, string $alias = ''): array
    {
        $names = Catalog::key($table);
        $prefix = $alias === '' ? '' : "{$alias}.";
        if ($names === []) {
            throw new SqlError("The table \"{$table['name']}\" has no primary key", '55000');
        }
        if (count($names) === 1) {
            return [$prefix.Db::quote($names[0]).' in ('.implode(', ', array_fill(0, count($keys), '?')).')', array_map(fn ($key) => $key[$names[0]], $keys)];
        }
        $params = [];
        $parts = [];
        foreach ($keys as $key) {
            $parts[] = '('.implode(' and ', array_map(fn ($name) => $prefix.Db::quote($name).' = ?', $names)).')';
            foreach ($names as $name) {
                $params[] = $key[$name];
            }
        }

        return ['('.implode(' or ', $parts).')', $params];
    }

    /** One whole row, past every policy */
    public function read(array $table, array $key): ?array
    {
        [$where, $params] = $this->whereKeys($table, [$key]);
        $list = implode(', ', array_map(Db::quote(...), array_keys($table['columns'])));

        return $this->db->one("select {$list} from ".Db::quote($table['phys'])." where {$where}", $params);
    }

    /** Of these rows, the ones a policy lets the caller act on */
    private function matching(array $table, array $keys, string $action, string $which = 'using'): array
    {
        $found = [];
        foreach (array_chunk($keys, self::CHUNK) as $chunk) {
            $compiler = $this->compiler();
            $condition = $compiler->policy($table, $action, 't', $which);
            [$where, $params] = $this->whereKeys($table, $chunk, 't');
            foreach ($params as $value) {
                $where = preg_replace('/\?/', $compiler->binds->add($value), $where, 1);
            }
            $list = implode(', ', array_map(fn ($name) => 't.'.Db::quote($name), Catalog::key($table)));
            [$sql, $params] = $compiler->binds->finish("select {$list} from ".Db::quote($table['phys'])." as t where {$where}".($condition === null ? '' : " and {$condition}"));
            array_push($found, ...$this->db->all($sql, $params));
        }

        return $found;
    }

    /** Rows that a change gives back, or was told to look for, must still be ones that the caller may see */
    private function mustSee(array $table, array $keys): void
    {
        if ($keys !== [] && $this->enforced() && count($this->matching($table, $keys, 'select')) !== count(array_unique(array_map(serialize(...), $keys)))) {
            throw new SqlError("new row violates row-level security policy for table \"{$table['name']}\"", '42501');
        }
    }

    /** Rows that were just written must be rows the caller may write. If not, nothing is kept. */
    private function checkRows(array $table, string $action, array $keys): void
    {
        if ($keys === []) {
            return;
        }
        foreach ($table['checks'] as $check) {
            if (empty($check['soft'])) {
                continue;
            }
            foreach (array_chunk($keys, self::CHUNK) as $chunk) {
                $compiler = $this->asOwner()->compiler();
                $condition = $compiler->rule($check['expr'], $table, 't');
                [$where, $params] = $this->whereKeys($table, $chunk, 't');
                foreach ($params as $value) {
                    $where = preg_replace('/\?/', $compiler->binds->add($value), $where, 1);
                }
                [$sql, $params] = $compiler->binds->finish('select 1 from '.Db::quote($table['phys'])." as t where {$where} and not coalesce({$condition}, 1) limit 1");
                if ($this->db->value($sql, $params) !== null) {
                    throw new SqlError("new row for relation \"{$table['name']}\" violates check constraint \"{$check['name']}\"", '23514');
                }
            }
        }
        if (! $this->enforced()) {
            return;
        }
        if (count($this->matching($table, $keys, $action, 'check')) !== count($keys)) {
            throw new SqlError("new row violates row-level security policy for table \"{$table['name']}\"", '42501');
        }
    }

    // ------------------------------------------------------------------ outbox

    private function announce(array $table, string $type, ?array $new, ?array $old): void
    {
        if (! $this->watched($table)) {
            return;
        }
        $json = fn (?array $row) => $row === null ? null : self::rowJson($table, $row);
        $key = $old === null ? null : array_intersect_key($old, array_flip(Catalog::key($table)));
        $this->db->run($this->project->sql('insert into {realtime.changes} (schema_name, table_name, type, record, old_record, created_at) values (?, ?, ?, ?, ?, ?)'), [
            $table['schema'], $table['name'], $type, $json($new), $key === null ? null : self::rowJson($table, $key), $this->now,
        ]);
    }

    public static function rowJson(array $table, array $row): string
    {
        $parts = [];
        foreach ($row as $name => $value) {
            if (isset($table['columns'][$name])) {
                $parts[] = Json::encode((string) $name).':'.Values::toJson($value, $table['columns'][$name]['type']);
            }
        }

        return '{'.implode(',', $parts).'}';
    }
}
