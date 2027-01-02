<?php

namespace Socket\Core\Schema;

use Socket\Core\Caller;
use Socket\Core\Data\Rows;
use Socket\Core\Data\Script;
use Socket\Core\Db\Db;
use Socket\Core\Fail;
use Socket\Core\Pl\PlParser;
use Socket\Core\Pl\Runner;
use Socket\Core\Project;
use Socket\Core\Sql\Compiler;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\Near;
use Socket\Core\Sql\Parser;
use Socket\Core\Sql\Scope;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Sql\Unsupported;
use Socket\Core\Sql\X;

/**
 * Applies Postgres SQL to a MySQL database: the catalog changes, and the MySQL tables follow.
 *
 * MySQL cannot take back a change to a table. So before each step Socket writes down how to undo
 * it. When a later step fails, or the server stops half way, the list is run backwards and the
 * database is as it was. Tables and columns that a script drops are only set aside at first, and
 * are gone when the whole script has worked.
 */
final class Applier
{
    use Rights;

    private Catalog $catalog;

    private Db $db;

    private bool $dry = false;

    private bool $system = false;

    /** @var array<string,true> tables this script made, so nothing in them needs saving */
    private array $made = [];

    /** @var array<string,true> tables whose rows were set aside before the script changed them */
    private array $saved = [];

    private bool $mixed = false;

    private string $journal;

    /** @var list<array> what each query of the script gave */
    private array $results = [];

    public function __construct(private Project $project)
    {
        $this->db = $project->db;
        $this->journal = Db::quote($project->config['prefix'].'socket__journal');
    }

    // ------------------------------------------------------------------ whole scripts

    /** @return array{notes:list<string>} what is kept but does not run */
    public function sql(string $sql, bool $dry = false, bool $system = false): array
    {
        $nodes = [];
        foreach (Lexer::statements($sql) as $statement) {
            $nodes[] = Parser::statement($statement);
        }

        return $this->nodes($nodes, $dry, $system);
    }

    /** @return array{results:list<array>,notes:list<string>} rows as the database holds them, with their types */
    public function script(string $sql, bool $dry = false): array
    {
        $done = $this->sql($sql, $dry);

        return ['results' => $this->results] + $done;
    }

    /** The hidden column that tells the rows of a table without a key apart */
    private const ROW_ADD = ', add column `'.Catalog::ROWID.'` bigint not null auto_increment primary key';

    private const ROW_DROP = ', drop column `'.Catalog::ROWID.'`';

    /** @param list<array|\Closure(self):void> $steps */
    public function nodes(array $steps, bool $dry = false, bool $system = false): array
    {
        if ($this->db->reading) {
            return $this->look($steps);
        }
        if (! $dry && ! $this->db->lock('schema:'.$this->project->ref(), 20)) {
            throw new Fail(409, 'busy', 'Another change to this database is still running. Try again in a moment.');
        }
        $before = null;
        try {
            if (! $dry) {
                $this->recover();
            }
            $before = $this->project->store()->load();
            $this->catalog = Catalog::fromArray($before->toArray(), $before->version);
            $this->project->useCatalog($this->catalog);
            $this->dry = $dry;
            $this->system = $system;
            $this->made = $this->saved = $this->results = $this->session = $this->local = [];
            $this->live = new \ArrayObject;
            $stored = count($this->catalog->stored);
            $changesRows = $changesTables = false;
            foreach ($steps as $step) {
                $kind = is_array($step) ? $step['k'] : '';
                $rows = in_array($kind, ['insert', 'update', 'delete', 'do', 'select', 'explain', 'truncate', 'set', 'values'], true) || ! is_array($step);
                $changesRows = $changesRows || $rows;
                $changesTables = $changesTables || ! $rows;
            }
            $this->mixed = $changesRows && $changesTables;
            $work = function () use ($steps) {
                foreach ($steps as $step) {
                    is_array($step) ? $this->step($step) : $step($this);
                }
            };
            // Without changes to tables, the database's own transaction does it all
            $changesTables || $dry ? $work() : $this->db->transaction($work);
            if (! $dry) {
                $this->finish($before);
            }

            return ['notes' => array_map(fn ($item) => "{$item['name']}: {$item['reason']}", array_slice($this->catalog->stored, $stored))];
        } catch (\Throwable $error) {
            if (! $dry && $before !== null) {
                $this->undo();
                $this->project->useCatalog($before);
            }
            throw $error;
        } finally {
            if ($dry) {
                $this->project->useCatalog($before);
            } else {
                $this->db->unlock('schema:'.$this->project->ref());
            }
        }
    }

    /** The queries of somebody who may only look, in a transaction that cannot write */
    private function look(array $steps): array
    {
        $this->catalog = $this->project->catalog();
        $this->results = $this->session = $this->local = [];
        $this->live = new \ArrayObject;
        foreach ($steps as $step) {
            if (! is_array($step) || ! in_array($step['k'], ['select', 'values', 'explain', 'set', 'nothing'], true)) {
                throw new SqlError('cannot execute this in a read-only transaction', '25006');
            }
            $this->step($step);
        }

        return ['notes' => []];
    }

    public static function prepare(Db $db, string $prefix): void
    {
        $db->run('create table if not exists '.Db::quote($prefix.'socket__journal').' (id bigint not null auto_increment primary key, kind varchar(10) not null, run longtext not null) engine=InnoDB default charset=utf8mb4 row_format=dynamic');
    }

    private function finish(Catalog $before): void
    {
        if ($this->catalog->toArray() === $before->toArray()) {
            // Only rows changed. Whoever knows the schema still knows it.
            $this->db->run("delete from {$this->journal} where kind = 'undo'");
            $this->runAfter();

            return;
        }
        $this->db->transaction(function () {
            $this->project->store()->save($this->catalog);
            $this->db->run("delete from {$this->journal} where kind = 'undo'");
        });
        $this->runAfter();
    }

    /** Steps that could not be taken back, once nothing needs taking back any more */
    private function runAfter(): void
    {
        foreach ($this->db->all("select id, run from {$this->journal} where kind = 'after' order by id") as $row) {
            $this->attempt($row['run']);
            $this->db->run("delete from {$this->journal} where id = ?", [$row['id']]);
        }
    }

    private function undo(): void
    {
        $this->db->run('set foreign_key_checks = 0');
        try {
            foreach ($this->db->all("select id, run from {$this->journal} where kind = 'undo' order by id desc") as $row) {
                $this->attempt($row['run']);
                $this->db->run("delete from {$this->journal} where id = ?", [$row['id']]);
            }
            $this->db->run("delete from {$this->journal}");
        } finally {
            $this->db->run('set foreign_key_checks = 1');
        }
    }

    private function attempt(string $sql): void
    {
        try {
            $this->db->run($sql);
        } catch (\Socket\Core\Db\DbError $error) {
            $this->project->host?->log('database', 'error', 'A clean-up step failed: '.$error->getMessage(), ['sql' => substr($sql, 0, 500)]);
        }
    }

    /** Finishes what a script left when the server stopped in the middle of it */
    private function recover(): void
    {
        if ($this->db->value("select count(*) from {$this->journal} where kind = 'undo'") > 0) {
            $this->undo();
        } else {
            $this->runAfter();
        }
    }

    /** Runs a change to a table, with the statements that undo it written down first */
    private function ddl(string $sql, string ...$undo): void
    {
        if ($this->dry) {
            return;
        }
        foreach (array_reverse($undo) as $statement) {
            $this->db->run("insert into {$this->journal} (kind, run) values ('undo', ?)", [$statement]);
        }
        $this->db->run($sql);
    }

    private function after(string $sql): void
    {
        if (! $this->dry) {
            $this->db->run("insert into {$this->journal} (kind, run) values ('after', ?)", [$sql]);
        }
    }

    // ------------------------------------------------------------------ one statement

    public function step(array $node): void
    {
        if (($this->session['role'] ?? null) !== null && ! in_array($node['k'], ['insert', 'update', 'delete', 'select', 'values', 'explain', 'do', 'set', 'nothing'], true)) {
            throw new SqlError("permission denied: the role {$this->session['role']} cannot do this", '42501');
        }
        match ($node['k']) {
            'create_schema' => $this->createSchema($node),
            'create_table' => $this->createTable($node),
            'alter_table' => $this->alterTable($node),
            'create_index' => $this->createIndex($node),
            'create_enum' => $this->createEnum($node),
            'create_composite' => $this->createComposite($node),
            'enum_add' => $this->enumAdd($node),
            'enum_rename' => $this->enumRename($node),
            'enum_rename_value' => $this->enumRenameValue($node),
            'create_policy' => $this->createPolicy($node),
            'alter_policy' => $this->alterPolicy($node),
            'create_function' => $this->createFunction($node),
            'alter_function' => $this->alterFunction($node),
            'create_trigger' => $this->createTrigger($node),
            'trigger_rename' => $this->renameTrigger($node),
            'create_view' => $this->createView($node),
            'create_extension' => $this->createExtension($node),
            'create_sequence' => $this->createSequence($node),
            'publication' => $this->publication($node),
            'grant' => $this->grant($node),
            'comment' => $this->comment($node),
            'drop' => $this->drop($node),
            'schema_rename' => $this->renameSchema($node),
            'view_rename' => $this->renameTable($this->must($node['name']), $node['to']),
            'index_rename' => $this->renameIndex($node),
            'truncate' => $this->truncate($node),
            'setval' => $this->setval($node),
            'nothing' => $this->nothing($node),
            'set' => isset($node['text']) ? $this->set($node) : $this->rows($node),
            'do' => $this->block($node),
            default => $this->rows($node),
        };
    }

    private function key(array $name): string
    {
        return ($name[0] ?? 'public').'.'.$name[1];
    }

    private function must(array $name, bool $change = true): array
    {
        $table = $this->catalog->tables[$this->key($name)] ?? throw new SqlError('relation "'.($name[0] === null ? '' : $name[0].'.').$name[1].'" does not exist', '42P01');
        if ($change) {
            $this->ownSchema($table['schema']);
        }

        return $table;
    }

    private function ownSchema(string $schema): void
    {
        if (! $this->system && Catalog::isClosed($schema)) {
            throw new SqlError("The schema \"{$schema}\" belongs to Socket", '42501');
        }
    }

    private function put(array $table): void
    {
        // The number that Postgres would give it. The dashboard's addresses have it, so it stays for good.
        $table['oid'] ??= $this->catalog->oid = max($this->catalog->oid, 20_000) + 400;
        $this->catalog->tables[$table['schema'].'.'.$table['name']] = $table;
    }

    /** @var array<string,?string> what the script itself set: the role and the claims to run as */
    private array $session = [];

    /** @var array<string,?string> what stood there before, for a change that ends with the transaction */
    private array $local = [];

    /** What set_config() set in the script */
    private \ArrayObject $live;

    private function setting(string $name, ?string $value, bool $local): void
    {
        if ($local) {
            $this->local += [$name => $this->session[$name] ?? null];
        } else {
            unset($this->local[$name]);
        }
        if ($name === 'role') {
            $value = in_array($value, [null, '', 'none', 'postgres', 'supabase_admin', 'service_role'], true) ? null : $value;
            if ($value !== null && ! in_array($value, Caller::ROLES, true)) {
                throw new SqlError("role \"{$value}\" does not exist", '22023');
            }
        }
        $this->session[$name] = $value;
    }

    private function set(array $node): void
    {
        if ($node['name'] === null) {
            $this->session = $this->local = [];

            return;
        }
        $this->setting($node['name'], $node['value'], $node['local']);
    }

    /** Runs the rest of the script as somebody else, the way the dashboard shows what a person would see */
    private function person(): ?Rows
    {
        $role = $this->session['role'] ?? null;
        if ($role === null) {
            return null;
        }
        $claims = json_decode($this->session['request.jwt.claims'] ?? '{}', true);
        foreach ($this->session as $name => $value) {
            if (str_starts_with($name, 'request.jwt.claim.') && $value !== null) {
                $claims[substr($name, 18)] = $value;
            }
        }
        $caller = new Caller($role, (is_array($claims) ? $claims : []) + ['role' => $role], array_filter($this->session, fn ($value) => $value !== null), $this->live);

        return new Rows($this->project, $caller, session: $this->setting(...));
    }

    private function owner(): Rows
    {
        return new Rows($this->project, new Caller('service_role', ['role' => 'service_role'], [], $this->live), false, schema: fn (array $node) => $this->step($node), session: $this->setting(...));
    }

    private function compiler(): Compiler
    {
        return new Compiler($this->catalog, $this->db, Caller::service(), false);
    }

    // ------------------------------------------------------------------ rows

    private function rows(array $node): void
    {
        if (in_array($node['k'], ['insert', 'update', 'delete'], true)) {
            $table = $this->must([$node['schema'], $node['name']], false);
            $this->saveRows($table);
        }
        if ($this->dry) {
            // Checks what can be checked without the tables the script would have made
            if (in_array($node['k'], ['select', 'values'], true) || ($node['k'] === 'insert' && ($node['q']['k'] ?? '') === 'select')) {
                $this->compileOnly($node['k'] === 'insert' ? $node['q'] : $node);
            }
            if ($node['k'] === 'insert') {
                foreach ($node['columns'] ?? [] as $column) {
                    isset($table['columns'][$column]) || throw new SqlError("column \"{$column}\" of relation \"{$table['name']}\" does not exist", '42703');
                }
            }

            return;
        }
        $this->results[] = (new Script($this->person() ?? $this->owner()))->run($node);
    }

    private function compileOnly(array $query): void
    {
        try {
            $this->compiler()->select($query);
        } catch (Unsupported) {
            // Functions such as setval() are run, not compiled
        }
    }

    /** Rows of a table that was there before are set aside, when MySQL could not take the change back itself */
    private function saveRows(array $table): void
    {
        $phys = $table['phys'];
        if ($this->dry || ! $this->mixed || isset($this->made[$phys]) || isset($this->saved[$phys]) || $table['kind'] === 'view') {
            return;
        }
        $this->saved[$phys] = true;
        $copy = $this->spare('save');
        $list = implode(', ', array_map(Db::quote(...), $this->realColumns($table)));
        $this->ddl('create table '.Db::quote($copy).' as select '.$list.' from '.Db::quote($phys),
            'delete from '.Db::quote($phys),
            'insert into '.Db::quote($phys)." ({$list}) select {$list} from ".Db::quote($copy),
            'drop table if exists '.Db::quote($copy));
        $this->after('drop table if exists '.Db::quote($copy));
    }

    /** @return list<string> */
    private function realColumns(array $table): array
    {
        $names = array_keys(array_filter($table['columns'], fn ($column) => $column['generated'] === null));

        return empty($table['rowid']) ? $names : [...$names, Catalog::ROWID];
    }

    private function spare(string $what): string
    {
        return substr($this->project->config['prefix'], 0, 20)."_{$what}_".bin2hex(random_bytes(6));
    }

    private function nothing(array $node): void
    {
        if ($node['what'] === 'end') {
            $this->session = $this->local + $this->session;
            $this->local = [];
        }
    }

    private function block(array $node): void
    {
        if ($node['language'] !== 'plpgsql') {
            throw SqlError::unsupported("DO in the language {$node['language']}");
        }
        $body = PlParser::body($node['body']);
        if ($this->dry) {
            return;
        }
        (new Runner($this->person() ?? $this->owner()))->block($body);
    }

    private function truncate(array $node): void
    {
        foreach ($node['tables'] as $name) {
            $table = $this->must($name);
            foreach ($this->catalog->incoming($this->key($name)) as $other) {
                $from = $other['from'];
                if ($node['cascade'] && ! in_array([$from['schema'], $from['name']], $node['tables'], true) && $from['name'] !== $table['name']) {
                    $this->truncate(['tables' => [[$from['schema'], $from['name']]]] + $node);
                }
            }
            $this->saveRows($table);
            if (! $this->dry) {
                $this->db->run('delete from '.Db::quote($table['phys']));
            }
        }
    }

    private function setval(array $node): void
    {
        $sequence = str_replace('"', '', $node['sequence']);
        $value = $node['value'] + ($node['called'] ? 1 : 0);
        foreach ($this->catalog->tables as $key => $table) {
            foreach ($table['columns'] as $column) {
                if ($column['identity'] === null) {
                    continue;
                }
                $names = ["{$key}.{$column['name']}", "{$key}_{$column['name']}_seq", "{$table['name']}_{$column['name']}_seq"];
                if (in_array($sequence, $names, true)) {
                    $this->ownSchema($table['schema']);
                    // MySQL itself never goes below the highest id in the table
                    $this->ddl('alter table '.Db::quote($table['phys']).' auto_increment = '.max(1, $value));

                    return;
                }
            }
        }
        $full = str_contains($sequence, '.') ? $sequence : "public.{$sequence}";
        if (! isset($this->catalog->sequences[$full])) {
            throw new SqlError("relation \"{$sequence}\" does not exist", '42P01');
        }
        if (! $this->dry) {
            $this->db->run($this->project->sql('update {socket.sequences} set value = ? where name = ?'), [$value - 1, $full]);
        }
    }

    // ------------------------------------------------------------------ schemas, types

    private function createSchema(array $node): void
    {
        $name = $node['name'];
        if (in_array($name, $this->catalog->schemas, true)) {
            if ($node['if'] || Catalog::isClosed($name)) {
                return;
            }
            throw new SqlError("schema \"{$name}\" already exists", '42P06');
        }
        if (Catalog::isClosed($name) && ! $this->system) {
            // Scripts from Supabase make these if they are not there. They are.
            return;
        }
        if (! preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $name)) {
            throw new SqlError("Not a valid schema name: {$name}", '42602');
        }
        $this->catalog->schemas[] = $name;
    }

    private function renameSchema(array $node): void
    {
        $this->ownSchema($node['name']);
        $this->ownSchema($node['to']);
        foreach ($this->catalog->of($node['name']) as $table) {
            $this->moveTable($table, $node['to'], $table['name']);
        }
        $this->catalog->schemas = array_map(fn ($schema) => $schema === $node['name'] ? $node['to'] : $schema, $this->catalog->schemas);
        if (isset($this->catalog->comments[$node['name']])) {
            $this->catalog->comments[$node['to']] = $this->catalog->comments[$node['name']];
            unset($this->catalog->comments[$node['name']]);
        }
    }

    private function createEnum(array $node): void
    {
        $key = $this->key($node['name']);
        $this->schemaMustExist($node['name'][0] ?? 'public');
        if (isset($this->catalog->enums[$key])) {
            throw new SqlError("type \"{$node['name'][1]}\" already exists", '42710');
        }
        $this->catalog->enums[$key] = $node['values'];
    }

    /** A composite type is what functions return and what their variables hold. A column cannot have it here. */
    private function createComposite(array $node): void
    {
        $key = $this->key($node['name']);
        $this->schemaMustExist($node['name'][0] ?? 'public');
        if (isset($this->catalog->enums[$key]) || isset($this->catalog->types[$key]) || isset($this->catalog->tables[$key])) {
            throw new SqlError("type \"{$node['name'][1]}\" already exists", '42710');
        }
        $this->catalog->composites[$key] = $node['fields'];
        $this->catalog->types[$key] = 'create type '.Dump::name(...explode('.', $key, 2)).' as ('.implode(', ', array_map(fn ($name, $type) => Dump::id($name).' '.$type, array_keys($node['fields']), $node['fields'])).')';
    }

    private function enumMust(array $name): string
    {
        $key = $this->key($name);
        if (! isset($this->catalog->enums[$key])) {
            throw new SqlError("type \"{$name[1]}\" does not exist", '42704');
        }

        return $key;
    }

    private function enumAdd(array $node): void
    {
        $key = $this->enumMust($node['name']);
        $values = $this->catalog->enums[$key];
        if (in_array($node['value'], $values, true)) {
            if ($node['if']) {
                return;
            }
            throw new SqlError("enum label \"{$node['value']}\" already exists", '42710');
        }
        $at = count($values);
        if ($node['place'] !== null) {
            $at = array_search($node['place'][1], $values, true);
            if ($at === false) {
                throw new SqlError("\"{$node['place'][1]}\" is not an existing enum label", '22023');
            }
            $at += $node['place'][0] === 'after' ? 1 : 0;
        }
        array_splice($values, $at, 0, [$node['value']]);
        $this->catalog->enums[$key] = $values;
    }

    private function enumRename(array $node): void
    {
        $key = $this->enumMust($node['name']);
        $new = ($node['name'][0] ?? 'public').'.'.$node['to'];
        $this->catalog->enums[$new] = $this->catalog->enums[$key];
        unset($this->catalog->enums[$key]);
        $names = [$node['name'][1], $key];
        foreach ($this->catalog->tables as &$table) {
            foreach ($table['columns'] as &$column) {
                $list = str_ends_with($column['type'], '[]') ? '[]' : '';
                if (in_array(substr($column['type'], 0, strlen($column['type']) - strlen($list)), $names, true)) {
                    $column['type'] = $node['to'].$list;
                }
            }
        }
    }

    private function enumRenameValue(array $node): void
    {
        $key = $this->enumMust($node['name']);
        $at = array_search($node['from'], $this->catalog->enums[$key], true);
        if ($at === false) {
            throw new SqlError("\"{$node['from']}\" is not an existing enum label", '22023');
        }
        $this->catalog->enums[$key][$at] = $node['to'];
        foreach ($this->catalog->tables as $table) {
            foreach ($table['columns'] as $column) {
                if ($this->catalog->enumOf($column['type']) !== null && in_array($column['type'], [$node['name'][1], $key], true)) {
                    $this->ddl('update '.Db::quote($table['phys']).' set '.Db::quote($column['name']).' = '.$this->db->literal($node['to']).' where '.Db::quote($column['name']).' = '.$this->db->literal($node['from']),
                        'update '.Db::quote($table['phys']).' set '.Db::quote($column['name']).' = '.$this->db->literal($node['from']).' where '.Db::quote($column['name']).' = '.$this->db->literal($node['to']));
                }
            }
        }
    }

    private function schemaMustExist(string $schema): void
    {
        $this->ownSchema($schema);
        if (! in_array($schema, $this->catalog->schemas, true)) {
            if (! $this->system) {
                throw new SqlError("schema \"{$schema}\" does not exist", '3F000');
            }
            $this->catalog->schemas[] = $schema;
        }
    }

    // ------------------------------------------------------------------ create table

    private function createTable(array $node): void
    {
        $schema = $node['name'][0] ?? 'public';
        $name = $node['name'][1];
        $key = "{$schema}.{$name}";
        if ($node['if'] && isset($this->catalog->tables[$key])) {
            return;
        }
        $this->schemaMustExist($schema);
        if (isset($this->catalog->tables[$key])) {
            throw new SqlError("relation \"{$name}\" already exists", '42P07');
        }
        if ($node['as'] !== null) {
            $this->createTableAs($node, $schema, $name);

            return;
        }
        $table = [
            'schema' => $schema, 'name' => $name, 'phys' => $this->freeName($schema, $name), 'kind' => 'table', 'columns' => [],
            'pk' => [], 'unique' => [], 'fks' => [], 'checks' => [], 'indexes' => [], 'rls' => false, 'rowid' => false, 'comment' => null,
        ];
        foreach ($node['columns'] as $column) {
            if (isset($table['columns'][$column['name']])) {
                throw new SqlError("column \"{$column['name']}\" specified more than once", '42701');
            }
            $table['columns'][$column['name']] = $this->column($column);
        }
        foreach ($node['constraints'] as $constraint) {
            $this->describe($table, $constraint);
        }
        $indexes = [];
        foreach ($node['like'] ?? [] as $like) {
            array_push($indexes, ...$this->like($table, $like['name'], $like['with']));
        }
        foreach ($table['pk'] as $column) {
            $table['columns'][$column]['nullable'] = false;
        }
        if (Catalog::key($table) === []) {
            $table['rowid'] = true;
        }
        $this->put($table);
        if (! $this->system) {
            // As on Supabase: the roles may ask, and the policies decide. No policy, no rows.
            $this->catalog->grants[$key] = $this->catalog->defaultRights($schema);
        }
        $lines = [];
        foreach ($table['columns'] as $column) {
            $lines[] = $this->columnSql($table, $column);
        }
        if ($table['rowid']) {
            $lines[] = Db::quote(Catalog::ROWID).' bigint not null auto_increment primary key';
        }
        if ($table['pk'] !== []) {
            $lines[] = 'primary key ('.$this->list($table['pk']).')';
        }
        foreach ($table['columns'] as $column) {
            if ($column['identity'] !== null && ($table['pk'][0] ?? null) !== $column['name']) {
                $lines[] = 'unique key '.Db::quote('auto_'.substr($column['name'], 0, 50)).' ('.Db::quote($column['name']).')';
            }
        }
        foreach ($table['unique'] as $unique) {
            $lines[] = 'unique key '.Db::quote(substr($unique['name'], 0, 64)).' ('.$this->list($unique['columns']).')';
        }
        foreach ($table['checks'] as $check) {
            if (empty($check['soft'])) {
                $lines[] = 'constraint '.Db::quote($check['phys']).' check '.$this->checkSql($table, $check['expr']);
            }
        }
        foreach ($table['fks'] as $foreign) {
            $lines[] = $this->foreignSql($table, $foreign);
        }
        $this->ddl('create table '.Db::quote($table['phys'])." (\n  ".implode(",\n  ", $lines)."\n) engine=InnoDB default charset=utf8mb4 collate={$this->db->collation} row_format=dynamic",
            'drop table if exists '.Db::quote($table['phys']));
        $this->made[$table['phys']] = true;
        foreach ($indexes as $index) {
            $this->createIndex(['table' => [$schema, $name], 'name' => null, 'if' => false] + $index);
        }
    }

    /**
     * Takes over the columns of another table, and what else was asked for
     *
     * @return list<array> the indexes to make afterwards
     */
    private function like(array &$table, array $name, array $with): array
    {
        $source = $this->must($name, false);
        foreach ($source['columns'] as $column) {
            if (isset($table['columns'][$column['name']])) {
                throw new SqlError("column \"{$column['name']}\" specified more than once", '42701');
            }
            foreach (['default' => 'defaults', 'identity' => 'identity', 'generated' => 'generated'] as $part => $word) {
                if (! in_array($word, $with, true)) {
                    $column[$part] = null;
                }
            }
            if (! in_array('comments', $with, true)) {
                unset($column['comment']);
            }
            $table['columns'][$column['name']] = $column;
        }
        if (in_array('constraints', $with, true)) {
            foreach ($source['checks'] as $check) {
                $this->describe($table, ['t' => 'check', 'name' => $check['name'], 'expr' => $check['expr']]);
            }
        }
        if (! in_array('indexes', $with, true)) {
            return [];
        }
        if ($source['pk'] !== []) {
            $this->describe($table, ['t' => 'pk', 'columns' => $source['pk']]);
        }
        foreach ($source['unique'] as $unique) {
            $this->describe($table, ['t' => 'unique', 'columns' => $unique['columns']]);
        }

        return array_map(fn ($index) => array_intersect_key($index, array_flip(['unique', 'method', 'columns', 'where', 'include'])), $source['indexes']);
    }

    private function createTableAs(array $node, string $schema, string $name): void
    {
        $query = $this->compiler()->select($node['as']);
        $columns = [];
        foreach ($query['cols'] as $column => $type) {
            $columns[] = ['name' => $column, 'type' => $type, 'nullable' => true, 'default' => null, 'identity' => null, 'generated' => null];
        }
        $this->createTable(['k' => 'create_table', 'name' => [$schema, $name], 'if' => false, 'columns' => $columns, 'constraints' => [], 'as' => null]);
        $this->rows(['k' => 'insert', 'schema' => $schema, 'name' => $name, 'as' => null, 'columns' => null, 'q' => $node['as'], 'conflict' => null, 'returning' => null]);
    }

    /** @param list<string> $names */
    private function list(array $names): string
    {
        return implode(', ', array_map(Db::quote(...), $names));
    }

    private function freeName(string $schema, string $name): string
    {
        $phys = Project::physical($this->project->config['prefix'], $schema, $name);
        $taken = array_column($this->catalog->tables, 'phys');
        while (in_array($phys, $taken, true) || (! $this->dry && $this->db->value('select count(*) from information_schema.tables where table_schema = database() and table_name = ?', [$phys]) > 0)) {
            if ($this->system) {
                throw new SqlError("The database already has a table named {$phys}. Choose another prefix, or an empty database.", '42P07');
            }
            $phys = substr(Project::physical($this->project->config['prefix'], $schema, $name), 0, 52).'_'.bin2hex(random_bytes(4));
        }

        return $phys;
    }

    /** What the catalog keeps of a column */
    private function column(array $column): array
    {
        $type = $column['type'];
        $kind = Types::kind($type);
        $enum = $this->catalog->enumOf($type);
        $base = Types::base(Types::element($type) ?? $type);
        if ($kind === 'other' && $enum === null && ! in_array($base, ['tsvector', 'geometry', 'geography', 'bit', 'bit varying', 'point', 'int4range', 'int8range', 'numrange', 'tsrange', 'tstzrange', 'daterange', 'macaddr8', 'hstore'], true)) {
            throw new SqlError("type \"{$type}\" does not exist", '42704');
        }
        if ($kind === 'other' && $enum === null) {
            $this->keep('column', $column['name'], '', "The type {$type} is kept as text");
        }
        $default = $column['default'];
        $identity = $column['identity'];
        if ($default !== null && preg_match('/^nextval\(/i', trim($default)) && $kind === 'int') {
            $default = null;
            $identity ??= 'by default';
        }
        if ($default !== null) {
            $this->checkDefault($default, $type, $column['name']);
        }

        return [
            'name' => $column['name'], 'type' => $type, 'nullable' => $column['nullable'] && $identity === null, 'default' => $default,
            'identity' => $identity, 'generated' => $column['generated'],
        ];
    }

    private function checkDefault(string $default, string $type, string $name): void
    {
        $x = $this->compiler()->expr(Parser::expression($default), new Scope);
        if ($x->type !== 'unknown') {
            $this->compiler()->cast($x, $type);
        } else {
            Values::fromText($x->literal, $type, $this->catalog->enumOf($type));
        }
    }

    /** Adds a constraint to the description of a table */
    private function describe(array &$table, array $constraint): array
    {
        foreach ($constraint['columns'] ?? [] as $column) {
            isset($table['columns'][$column]) || throw new SqlError("column \"{$column}\" named in key does not exist", '42703');
        }
        $names = array_column([...$table['unique'], ...$table['fks'], ...$table['checks']], 'name');
        $name = $constraint['name'] ?? null;
        if ($name === null) {
            $middle = $constraint['t'] === 'check' ? (isset($constraint['column']) ? "_{$constraint['column']}" : '') : '_'.implode('_', $constraint['columns']);
            $tail = ['pk' => 'pkey', 'unique' => 'key', 'check' => 'check', 'fk' => 'fkey'][$constraint['t']];
            $name = $base = "{$table['name']}{$middle}_{$tail}";
            for ($n = 1; in_array($name, $names, true); $n++) {
                $name = $base.$n;
            }
        } elseif (in_array($name, $names, true)) {
            throw new SqlError("constraint \"{$name}\" for relation \"{$table['name']}\" already exists", '42710');
        }
        // MySQL wants these names to be different in the whole database
        $phys = substr($name, 0, 56).'~'.bin2hex(random_bytes(3));
        switch ($constraint['t']) {
            case 'pk':
                if ($table['pk'] !== []) {
                    throw new SqlError("multiple primary keys for table \"{$table['name']}\" are not allowed", '42P16');
                }
                $table['pk'] = $constraint['columns'];

                return ['name' => $name, 'columns' => $constraint['columns']];
            case 'unique':
                return $table['unique'][] = ['name' => $name, 'columns' => $constraint['columns']];
            case 'check':
                $check = ['name' => $name, 'expr' => $constraint['expr'], 'phys' => $phys];
                $check += $this->softOrNot($table, $constraint['expr']);

                return $table['checks'][] = $check;
            case 'fk':
                $target = $constraint['ref'][0] === null && $constraint['ref'][1] === $table['name'] || $this->key($constraint['ref']) === $table['schema'].'.'.$table['name']
                    ? $table : $this->must($constraint['ref'], false);
                if ($target['kind'] === 'view') {
                    throw new SqlError("referenced relation \"{$target['name']}\" is not a table", '42809');
                }
                $columns = $constraint['refcols'] ?? $target['pk'];
                if (count($columns) !== count($constraint['columns'])) {
                    throw new SqlError('number of referencing and referenced columns for foreign key disagree', '42830');
                }
                if ($constraint['delete'] === 'set default' || $constraint['update'] === 'set default') {
                    throw SqlError::unsupported('ON DELETE SET DEFAULT');
                }

                return $table['fks'][] = [
                    'name' => $name, 'phys' => $phys, 'columns' => $constraint['columns'], 'ref' => [$target['schema'], $target['name']], 'refcols' => $columns,
                    'delete' => $constraint['delete'], 'update' => $constraint['update'],
                ];
        }
        throw SqlError::unsupported('This constraint');
    }

    /** A check that MySQL cannot hold itself is looked at by Socket after each write */
    private function softOrNot(array $table, string $expression): array
    {
        $this->bare($table, $expression);
        $soft = (bool) preg_match('/\b(now|current_date|current_timestamp|auth|select|random)\b/i', $expression);

        return $soft ? ['soft' => true] : [];
    }

    /** An expression over the columns of one table, for a definition */
    private function bare(array $table, string $expression): string
    {
        $compiler = $this->compiler();
        $scope = (new Scope)->table($table['name'], array_map(fn ($column) => $column['type'], $table['columns']), '');

        return $compiler->inline($compiler->condition(Parser::expression($expression), $scope));
    }

    private function checkSql(array $table, string $expression): string
    {
        return '('.$this->bare($table, $expression).')';
    }

    /** Whether MySQL needs a column's text to be short, because a key holds it */
    private function isKeyed(array $table, string $column): bool
    {
        if (in_array($column, $table['pk'], true)) {
            return true;
        }
        foreach ([...$table['unique'], ...$table['fks']] as $key) {
            if (in_array($column, $key['columns'], true)) {
                return true;
            }
        }
        foreach ($table['indexes'] as $index) {
            if ($index['unique'] && in_array($column, array_column($index['columns'], 'name'), true)) {
                return true;
            }
        }
        foreach ($this->catalog->incoming($table['schema'].'.'.$table['name']) as $other) {
            if (in_array($column, $other['fk']['refcols'], true)) {
                return true;
            }
        }

        return false;
    }

    private function mysqlType(array $table, array $column): string
    {
        // Both ends of a foreign key have the same type in MySQL
        foreach ($table['fks'] as $foreign) {
            $at = array_search($column['name'], $foreign['columns'], true);
            if ($at === false) {
                continue;
            }
            $target = $foreign['ref'] === [$table['schema'], $table['name']] ? $table : $this->catalog->tables[implode('.', $foreign['ref'])];
            $other = $target['columns'][$foreign['refcols'][$at]] ?? throw new SqlError("column \"{$foreign['refcols'][$at]}\" referenced in foreign key constraint does not exist", '42703');
            if (Types::kind($other['type']) !== Types::kind($column['type'])) {
                throw new SqlError("foreign key constraint \"{$foreign['name']}\" cannot be implemented", '42804', "Key columns \"{$column['name']}\" and \"{$other['name']}\" are of incompatible types: {$column['type']} and {$other['type']}.");
            }

            return Values::mysqlType($other['type'], true, $this->db, $this->catalog->enumOf($other['type']) !== null);
        }

        return Values::mysqlType($column['type'], $this->isKeyed($table, $column['name']), $this->db, $this->catalog->enumOf($column['type']) !== null);
    }

    private function columnSql(array $table, array $column, ?string $as = null, bool $nullable = false): string
    {
        $sql = Db::quote($as ?? $column['name']).' '.$this->mysqlType($table, $column);
        if ($column['generated'] !== null) {
            $compiler = $this->compiler();
            $scope = (new Scope)->table($table['name'], array_map(fn ($other) => $other['type'], $table['columns']), '');
            $x = $compiler->expr(Parser::expression($column['generated']), $scope);

            return $sql.' generated always as ('.$compiler->inline($compiler->cast($compiler->settle($x), $column['type'])->sql).') stored';
        }

        return $sql.($column['nullable'] || $nullable ? ' null' : ' not null').($column['identity'] !== null && ! $nullable ? ' auto_increment' : '');
    }

    private function foreignSql(array $table, array $foreign): string
    {
        $target = $foreign['ref'] === [$table['schema'], $table['name']] ? $table : $this->catalog->tables[implode('.', $foreign['ref'])];
        $action = fn (string $value) => $value === 'no action' ? 'restrict' : $value;

        return 'constraint '.Db::quote($foreign['phys']).' foreign key ('.$this->list($foreign['columns']).') references '.Db::quote($target['phys'])
            .' ('.$this->list($foreign['refcols']).') on delete '.$action($foreign['delete']).' on update '.$action($foreign['update']);
    }

    // ------------------------------------------------------------------ alter table

    private function alterTable(array $node): void
    {
        $key = $this->key($node['name']);
        if (! isset($this->catalog->tables[$key]) && $node['if']) {
            return;
        }
        $table = $this->must($node['name'], false);
        foreach ($node['do'] as $change) {
            if ($change['a'] === 'rls' || $change['a'] === 'nothing' || $change['a'] === 'trigger') {
                // The triggers there are the app's own, such as the one that makes a profile for each new user
                if (Catalog::isClosed($table['schema']) && $change['a'] === 'rls' && ! $this->system) {
                    continue;
                }
            } else {
                $this->ownSchema($table['schema']);
            }
            $table = $this->catalog->tables[$key];
            if ($table['kind'] === 'view' && ! in_array($change['a'], ['rename', 'nothing', 'set_schema'], true)) {
                throw new SqlError("\"{$table['name']}\" is not a table", '42809');
            }
            $phys = Db::quote($table['phys']);
            switch ($change['a']) {
                case 'nothing':
                    break;
                case 'rls':
                    $table['rls'] = $change['on'];
                    $this->put($table);
                    break;
                case 'trigger':
                    foreach ($this->catalog->triggers[$key] ?? [] as $index => $trigger) {
                        if (in_array($change['name'], ['all', 'user', $trigger['name']], true)) {
                            $this->catalog->triggers[$key][$index]['enabled'] = $change['on'];
                        }
                    }
                    break;
                case 'add_column':
                    $this->addColumn($table, $change);
                    break;
                case 'drop_column':
                    $this->dropColumn($table, $change);
                    break;
                case 'rename_column':
                    $this->renameColumn($table, $change['from'], $change['to']);
                    break;
                case 'rename':
                    $this->renameTable($table, $change['to']);
                    $key = "{$table['schema']}.{$change['to']}";
                    break;
                case 'set_schema':
                    $this->schemaMustExist($change['to']);
                    $this->moveTable($table, $change['to'], $table['name']);
                    $key = "{$change['to']}.{$table['name']}";
                    break;
                case 'add_constraint':
                    $this->addConstraint($table, $change['c']);
                    break;
                case 'drop_constraint':
                    $this->dropConstraint($table, $change);
                    break;
                case 'rename_constraint':
                    foreach (['unique', 'fks', 'checks'] as $kind) {
                        foreach ($table[$kind] as $index => $constraint) {
                            if ($constraint['name'] === $change['from']) {
                                if ($kind === 'unique') {
                                    $this->ddl("alter table {$phys} rename index ".Db::quote($change['from']).' to '.Db::quote($change['to']),
                                        "alter table {$phys} rename index ".Db::quote($change['to']).' to '.Db::quote($change['from']));
                                }
                                $table[$kind][$index]['name'] = $change['to'];
                            }
                        }
                    }
                    $this->put($table);
                    break;
                case 'set_default':
                    $column = $this->columnMust($table, $change['name']);
                    if ($change['default'] !== null) {
                        $column = $this->column(['default' => $change['default']] + $column);
                        if ($column['identity'] !== null && $table['columns'][$change['name']]['identity'] === null) {
                            $this->setIdentity($table, $change['name'], 'by default');
                            break;
                        }
                    }
                    $table['columns'][$change['name']]['default'] = $change['default'];
                    $this->put($table);
                    break;
                case 'set_nullable':
                    $column = $this->columnMust($table, $change['name']);
                    if ($column['nullable'] === $change['nullable']) {
                        break;
                    }
                    if (! $change['nullable'] && ! $this->dry && ! isset($this->made[$table['phys']])
                        && $this->db->value("select 1 from {$phys} where ".Db::quote($change['name']).' is null limit 1') !== null) {
                        throw new SqlError("column \"{$change['name']}\" of relation \"{$table['name']}\" contains null values", '23502');
                    }
                    $table['columns'][$change['name']]['nullable'] = $change['nullable'];
                    $this->put($table);
                    $this->ddl("alter table {$phys} modify column ".$this->columnSql($table, $table['columns'][$change['name']]),
                        "alter table {$phys} modify column ".$this->columnSql($table, $column));
                    break;
                case 'set_identity':
                    $this->setIdentity($table, $change['name'], $change['identity']);
                    break;
                case 'set_type':
                    $this->setType($table, $change);
                    break;
                default:
                    throw SqlError::unsupported('This change to a table');
            }
        }
    }

    private function columnMust(array $table, string $name): array
    {
        return $table['columns'][$name] ?? throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" does not exist", '42703');
    }

    private function addColumn(array $table, array $change): void
    {
        $name = $change['column']['name'];
        if (isset($table['columns'][$name])) {
            if ($change['if']) {
                return;
            }
            throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" already exists", '42701');
        }
        $phys = Db::quote($table['phys']);
        $column = $this->column($change['column']);
        $table['columns'][$name] = $column;
        if ($column['identity'] !== null) {
            // MySQL counts in one column only, so the new one takes the place of the hidden one
            [$drop, $add] = $table['rowid'] ? [self::ROW_DROP, self::ROW_ADD] : ['', ''];
            $table['rowid'] = false;
            $this->put($table);
            $this->ddl("alter table {$phys} add column ".$this->columnSql($table, $column).', add unique key '.Db::quote('auto_'.substr($name, 0, 50)).' ('.Db::quote($name).')'.$drop, "alter table {$phys} drop column ".Db::quote($name).$add);
        } else {
            foreach ($change['constraints'] as $constraint) {
                // So that the column gets a type that a key can hold
                if ($constraint['t'] === 'unique' || $constraint['t'] === 'fk') {
                    $preview = $table;
                    $this->describe($preview, $constraint);
                    $this->put($preview);
                }
            }
            $shape = $this->catalog->tables["{$table['schema']}.{$table['name']}"] ?? $table;
            $shape['columns'][$name] = $column;
            $this->ddl("alter table {$phys} add column ".$this->columnSql($shape, $column, nullable: true), "alter table {$phys} drop column ".Db::quote($name));
            $this->put($table);
            if ($column['generated'] === null) {
                if ($column['default'] !== null && ! $this->dry) {
                    $compiler = $this->compiler();
                    $x = $compiler->cast($compiler->settle($compiler->expr(Parser::expression($column['default']), new Scope)), $column['type']);
                    [$sql, $params] = $compiler->binds->finish("update {$phys} set ".Db::quote($name)." = {$x->sql}");
                    $this->db->run($sql, $params);
                }
                if (! $column['nullable']) {
                    if (! $this->dry && $column['default'] === null && $this->db->value("select 1 from {$phys} limit 1") !== null) {
                        throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" contains null values", '23502');
                    }
                    $this->ddl("alter table {$phys} modify column ".$this->columnSql($shape, $column));
                }
            }
        }
        foreach ($change['constraints'] as $constraint) {
            $this->addConstraint($this->catalog->tables["{$table['schema']}.{$table['name']}"], $constraint);
        }
    }

    private function mentions(?string $expression, string $name): bool
    {
        if ($expression === null) {
            return false;
        }
        foreach (Lexer::tokens($expression) as $token) {
            if (($token[0] === 'id' || $token[0] === 'qid') && $token[1] === $name) {
                return true;
            }
        }

        return false;
    }

    private function dropColumn(array $table, array $change): void
    {
        $name = $change['name'];
        if (! isset($table['columns'][$name])) {
            if ($change['if']) {
                return;
            }
            $this->columnMust($table, $name);
        }
        $key = "{$table['schema']}.{$table['name']}";
        $column = $table['columns'][$name];
        foreach ($this->catalog->policies[$key] ?? [] as $policy) {
            if ($this->mentions($policy['using'], $name) || $this->mentions($policy['check'], $name)) {
                if (! $change['cascade']) {
                    throw new SqlError("cannot drop column {$name} of table {$table['name']} because other objects depend on it", '2BP01', "policy {$policy['name']} on table {$table['name']} depends on column {$name}", 'Use DROP ... CASCADE to drop the dependent objects too.');
                }
                $this->catalog->policies[$key] = array_values(array_filter($this->catalog->policies[$key], fn ($other) => $other['name'] !== $policy['name']));
            }
        }
        foreach ($this->catalog->incoming($key) as $other) {
            if (in_array($name, $other['fk']['refcols'], true)) {
                if (! $change['cascade']) {
                    throw new SqlError("cannot drop column {$name} of table {$table['name']} because other objects depend on it", '2BP01', "constraint {$other['fk']['name']} on table {$other['from']['name']} depends on column {$name}");
                }
                $this->dropConstraint($this->catalog->tables["{$other['from']['schema']}.{$other['from']['name']}"], ['name' => $other['fk']['name'], 'if' => true, 'cascade' => true]);
            }
        }
        if (in_array($name, $table['pk'], true)) {
            throw SqlError::unsupported('Dropping a column of the primary key');
        }
        foreach (['fks', 'unique'] as $kind) {
            foreach ($this->catalog->tables[$key][$kind] as $constraint) {
                if (in_array($name, $constraint['columns'], true)) {
                    $this->dropConstraint($this->catalog->tables[$key], ['name' => $constraint['name'], 'if' => true, 'cascade' => true]);
                }
            }
        }
        foreach ($this->catalog->tables[$key]['checks'] as $check) {
            if ($this->mentions($check['expr'], $name)) {
                $this->dropConstraint($this->catalog->tables[$key], ['name' => $check['name'], 'if' => true, 'cascade' => true]);
            }
        }
        foreach ($this->catalog->tables[$key]['indexes'] as $index) {
            if ($this->uses($index, $name)) {
                $this->dropIndex($this->catalog->tables[$key], $index);
            }
        }
        $table = $this->catalog->tables[$key];
        $phys = Db::quote($table['phys']);
        if ($column['generated'] !== null || $column['identity'] !== null) {
            [$add, $drop] = $column['identity'] !== null && $table['pk'] === [] ? [self::ROW_ADD, self::ROW_DROP] : ['', ''];
            $table['rowid'] = $table['rowid'] || $add !== '';
            $this->ddl("alter table {$phys} drop column ".Db::quote($name).$add, "alter table {$phys} add column ".$this->columnSql($table, $column).($column['identity'] !== null ? ' unique' : '').$drop);
        } else {
            $aside = '_gone_'.bin2hex(random_bytes(5));
            $this->ddl("alter table {$phys} change column ".Db::quote($name).' '.$this->columnSql($table, $column, $aside, true),
                "alter table {$phys} change column ".Db::quote($aside).' '.$this->columnSql($table, $column));
            $this->after("alter table {$phys} drop column ".Db::quote($aside));
        }
        unset($table['columns'][$name]);
        $this->put($table);
    }

    /** A new name inside the text of an expression, where the old one stood */
    private function renamed(?string $expression, string $from, string $to, ?string $table = null): ?string
    {
        if ($expression === null) {
            return null;
        }
        $result = '';
        $at = 0;
        $tokens = Lexer::tokens($expression);
        foreach ($tokens as $index => $token) {
            if (($token[0] !== 'id' && $token[0] !== 'qid') || $token[1] !== $from) {
                continue;
            }
            $after = $tokens[$index + 1];
            $before = $tokens[$index - 1] ?? ['', ''];
            $isCall = $after[1] === '(' && $after[0] === 'op';
            $prefix = $before[1] === '.' ? ($tokens[$index - 2][1] ?? '') : null;
            if ($isCall || ($table !== null && $prefix !== null && $prefix !== $table)) {
                continue;
            }
            $result .= substr($expression, $at, $token[2] - $at).(preg_match('/^[a-z_][a-z0-9_]*$/', $to) ? $to : Db::quote($to));
            $at = $token[3];
        }

        return $result.substr($expression, $at);
    }

    private function renameColumn(array $table, string $from, string $to): void
    {
        $this->columnMust($table, $from);
        $before = $table;
        if (isset($table['columns'][$to])) {
            throw new SqlError("column \"{$to}\" of relation \"{$table['name']}\" already exists", '42701');
        }
        $key = "{$table['schema']}.{$table['name']}";
        $swap = fn (array $names) => array_map(fn ($name) => $name === $from ? $to : $name, $names);
        $columns = [];
        foreach ($table['columns'] as $name => $column) {
            $column['generated'] = $this->renamed($column['generated'], $from, $to);
            if ($name === $from) {
                $column['name'] = $name = $to;
            }
            $columns[$name] = $column;
        }
        $table['columns'] = $columns;
        $table['pk'] = $swap($table['pk']);
        foreach (['unique', 'fks'] as $kind) {
            foreach ($table[$kind] as &$constraint) {
                $constraint['columns'] = $swap($constraint['columns']);
                if ($kind === 'fks' && $constraint['ref'] === [$table['schema'], $table['name']]) {
                    $constraint['refcols'] = $swap($constraint['refcols']);
                }
            }
            unset($constraint);
        }
        foreach ($table['checks'] as &$check) {
            $check['expr'] = $this->renamed($check['expr'], $from, $to);
        }
        unset($check);
        foreach ($table['indexes'] as &$index) {
            foreach ($index['columns'] as &$column) {
                $column['name'] = $column['name'] === $from ? $to : $column['name'];
                $column['expr'] = $this->renamed($column['expr'], $from, $to);
            }
            unset($column);
            $index['where'] = $this->renamed($index['where'], $from, $to);
        }
        unset($index);
        $this->put($table);
        foreach ($this->catalog->tables as $other => $item) {
            foreach ($item['fks'] ?? [] as $index => $foreign) {
                if ($foreign['ref'] === [$table['schema'], $table['name']] && $other !== $key) {
                    $this->catalog->tables[$other]['fks'][$index]['refcols'] = $swap($foreign['refcols']);
                }
            }
        }
        foreach ($this->catalog->columnGrants[$key] ?? [] as $role => $rights) {
            $this->catalog->columnGrants[$key][$role] = array_map($swap, $rights);
        }
        foreach ($this->catalog->policies[$key] ?? [] as $index => $policy) {
            foreach (['using', 'check'] as $part) {
                $this->catalog->policies[$key][$index][$part] = $this->renamed($policy[$part], $from, $to, $table['name']);
            }
        }
        $phys = Db::quote($table['phys']);
        $loose = $this->loosen($before, $from);
        $this->ddl("alter table {$phys} rename column ".Db::quote($from).' to '.Db::quote($to), "alter table {$phys} rename column ".Db::quote($to).' to '.Db::quote($from));
        $this->fasten($key, $loose);
    }

    private function renameTable(array $table, string $to): void
    {
        $this->moveTable($table, $table['schema'], $to);
    }

    /** The MySQL table keeps the name it was made with. Only the catalog knows the new one. */
    private function moveTable(array $table, string $schema, string $name): void
    {
        $from = "{$table['schema']}.{$table['name']}";
        $to = "{$schema}.{$name}";
        if (isset($this->catalog->tables[$to])) {
            throw new SqlError("relation \"{$name}\" already exists", '42P07');
        }
        unset($this->catalog->tables[$from]);
        foreach ($table['fks'] ?? [] as $index => $foreign) {
            if ($foreign['ref'] === [$table['schema'], $table['name']]) {
                $table['fks'][$index]['ref'] = [$schema, $name];
            }
        }
        $old = [$table['schema'], $table['name']];
        $table['schema'] = $schema;
        $table['name'] = $name;
        $this->catalog->tables[$to] = $table;
        foreach ($this->catalog->tables as $key => $other) {
            foreach ($other['fks'] ?? [] as $index => $foreign) {
                if ($foreign['ref'] === $old) {
                    $this->catalog->tables[$key]['fks'][$index]['ref'] = [$schema, $name];
                }
            }
            if ($other['kind'] === 'view' && $this->mentions($other['sql'], $old[1])) {
                $this->catalog->tables[$key]['sql'] = $this->renamed($other['sql'], $old[1], $name);
            }
        }
        foreach (['policies', 'grants', 'columnGrants', 'triggers'] as $part) {
            if (isset($this->catalog->{$part}[$from])) {
                $this->catalog->{$part}[$to] = $this->catalog->{$part}[$from];
                unset($this->catalog->{$part}[$from]);
            }
        }
        foreach ($this->catalog->policies as $key => $policies) {
            foreach ($policies as $index => $policy) {
                foreach (['using', 'check'] as $part) {
                    if ($this->mentions($policy[$part], $old[1])) {
                        $this->catalog->policies[$key][$index][$part] = $this->renamed($policy[$part], $old[1], $name);
                    }
                }
            }
        }
        $this->catalog->publication = array_map(fn ($item) => $item === $from ? $to : $item, $this->catalog->publication);
    }

    private function setIdentity(array $table, string $name, ?string $identity): void
    {
        $column = $this->columnMust($table, $name);
        if (Types::kind($column['type']) !== 'int') {
            throw new SqlError('identity column type must be smallint, integer, or bigint', '22023');
        }
        [$rows, $back] = ['', ''];
        if (($column['identity'] === null) !== ($identity === null)) {
            if ($table['rowid']) {
                [$rows, $back] = [self::ROW_DROP, self::ROW_ADD];
                $table['rowid'] = false;
            } elseif ($identity === null && $table['pk'] === []) {
                [$rows, $back] = [self::ROW_ADD, self::ROW_DROP];
                $table['rowid'] = true;
            }
        }
        $table['columns'][$name] = ['identity' => $identity, 'nullable' => false, 'default' => null] + $column;
        $this->put($table);
        if (($column['identity'] === null) === ($identity === null)) {
            return;
        }
        $phys = Db::quote($table['phys']);
        $index = '';
        if ($identity !== null && ($table['pk'][0] ?? null) !== $name) {
            $index = ', add unique key '.Db::quote('auto_'.substr($name, 0, 50)).' ('.Db::quote($name).')';
        }
        $this->ddl("alter table {$phys} modify column ".$this->columnSql($table, $table['columns'][$name]).$index.$rows, "alter table {$phys} modify column ".$this->columnSql($table, $column).$back);
    }

    private function setType(array $table, array $change): void
    {
        $this->columnMust($table, $change['name']);
        $loose = $this->loosen($table, $change['name']);
        $this->changeType($table, $change);
        $this->fasten("{$table['schema']}.{$table['name']}", $loose);
    }

    private function changeType(array $table, array $change): void
    {
        $name = $change['name'];
        $old = $this->columnMust($table, $name);
        if ($old['identity'] !== null && Types::kind($change['type']) !== 'int') {
            throw new SqlError('identity column type must be smallint, integer, or bigint', '22023');
        }
        $new = $this->column(['type' => $change['type'], 'default' => null] + $old);
        $new['default'] = $old['default'];
        $after = $table;
        $after['columns'][$name] = $new;
        $phys = Db::quote($table['phys']);
        $enum = $this->catalog->enumOf($change['type']) !== null;
        $plain = $change['using'] === null;
        if (! $plain && Types::size($new['type']) === []) {
            // "using name::type" says no more than the change itself
            $using = Parser::expression($change['using']);
            $using = $using['k'] === 'cast' ? $using['e'] : $using;
            $plain = $using['k'] === 'col' && $using['p'] === [$name];
        }
        if ($plain && Types::kind($old['type']) === Types::kind($new['type']) && ! $enum && Types::kind($new['type']) !== 'array') {
            if (Types::size($new['type']) !== [] && ! $this->dry && Types::kind($new['type']) === 'text') {
                $size = Types::size($new['type'])[0];
                if ($this->db->value("select 1 from {$phys} where char_length(".Db::quote($name).") > {$size} limit 1") !== null) {
                    throw new SqlError("value too long for type {$new['type']}", '22001');
                }
            }
            $this->put($after);
            $this->ddl("alter table {$phys} modify column ".$this->columnSql($after, $new), "alter table {$phys} modify column ".$this->columnSql($table, $old));

            return;
        }
        if ($this->isKeyed($table, $name)) {
            throw SqlError::unsupported('Changing the kind of a column that a key uses');
        }
        $compiler = $this->compiler();
        $scope = (new Scope)->table($table['name'], array_map(fn ($column) => $column['type'], $table['columns']), '');
        $source = $compiler->settle($compiler->expr($change['using'] === null ? ['k' => 'col', 'p' => [$name]] : Parser::expression($change['using']), $scope));
        $value = $compiler->cast($source, $new['type']);
        if ($change['using'] === null && ! in_array(Types::kind($new['type']), ['text'], true) && Types::kind($old['type']) === 'text' && ! $enum) {
            throw new SqlError("column \"{$name}\" cannot be cast automatically to type {$new['type']}", '42804', hint: "You might need to specify \"USING {$name}::{$new['type']}\".");
        }
        $fresh = '_new_'.bin2hex(random_bytes(5));
        $aside = '_gone_'.bin2hex(random_bytes(5));
        $this->ddl("alter table {$phys} add column ".$this->columnSql($after, $new, $fresh, true).' after '.Db::quote($name), "alter table {$phys} drop column ".Db::quote($fresh));
        if (! $this->dry) {
            [$sql, $params] = $compiler->binds->finish("update {$phys} set ".Db::quote($fresh)." = {$value->sql}");
            $this->db->run($sql, $params);
            if ($this->db->value("select 1 from {$phys} where ".Db::quote($fresh).' is null and '.Db::quote($name).' is not null limit 1') !== null && $change['using'] === null) {
                throw new SqlError("a value of column \"{$name}\" does not fit the type {$new['type']}", '22P02');
            }
        }
        $this->ddl("alter table {$phys} change column ".Db::quote($name).' '.$this->columnSql($table, $old, $aside, true), "alter table {$phys} change column ".Db::quote($aside).' '.$this->columnSql($table, $old));
        $this->put($after);
        $this->ddl("alter table {$phys} change column ".Db::quote($fresh).' '.$this->columnSql($after, $new, $name), "alter table {$phys} change column ".Db::quote($name).' '.$this->columnSql($after, $new, $fresh, true));
        $this->after("alter table {$phys} drop column ".Db::quote($aside));
    }

    // ------------------------------------------------------------------ constraints and indexes

    /** Makes the text columns of a new key short enough for MySQL to hold in it */
    private function fitKey(array $before, array $after, array $columns): void
    {
        $phys = Db::quote($after['phys']);
        foreach ($columns as $name) {
            $this->catalog->tables["{$after['schema']}.{$after['name']}"] = $before;
            $old = $this->mysqlType($before, $before['columns'][$name]);
            $oldSql = $this->columnSql($before, $before['columns'][$name]);
            $this->catalog->tables["{$after['schema']}.{$after['name']}"] = $after;
            $new = $this->mysqlType($after, $after['columns'][$name]);
            if ($old !== $new) {
                if (! $this->dry && str_contains($new, 'varchar(255)') && $this->db->value("select 1 from {$phys} where char_length(".Db::quote($name).') > 255 limit 1') !== null) {
                    throw new SqlError("MySQL holds at most 255 characters in a key, and column \"{$name}\" has longer values", '54000');
                }
                $this->ddl("alter table {$phys} modify column ".$this->columnSql($after, $after['columns'][$name]), "alter table {$phys} modify column {$oldSql}");
            }
        }
    }

    private function addConstraint(array $table, array $constraint): void
    {
        $before = $table;
        $added = $this->describe($table, $constraint);
        $phys = Db::quote($table['phys']);
        switch ($constraint['t']) {
            case 'pk':
                foreach ($constraint['columns'] as $name) {
                    $table['columns'][$name]['nullable'] = false;
                }
                $rowid = $table['rowid'];
                $table['rowid'] = false;
                $this->fitKey($before, $table, $constraint['columns']);
                $this->put($table);
                foreach ($constraint['columns'] as $name) {
                    if ($before['columns'][$name]['nullable']) {
                        $this->ddl("alter table {$phys} modify column ".$this->columnSql($table, $table['columns'][$name]), "alter table {$phys} modify column ".$this->columnSql($table, ['nullable' => true] + $table['columns'][$name]));
                    }
                }
                $list = $this->list($constraint['columns']);
                // The counting column needs no index of its own once the key starts with it
                $auto = $table['columns'][$constraint['columns'][0]]['identity'] !== null ? Db::quote('auto_'.substr($constraint['columns'][0], 0, 50)) : null;
                $this->ddl("alter table {$phys} add primary key ({$list})".($rowid ? self::ROW_DROP : '').($auto === null ? '' : ", drop index {$auto}"),
                    "alter table {$phys} drop primary key".($rowid ? self::ROW_ADD : '').($auto === null ? '' : ", add unique key {$auto} (".Db::quote($constraint['columns'][0]).')'));

                return;
            case 'unique':
                $this->fitKey($before, $table, $constraint['columns']);
                $this->put($table);
                $index = Db::quote(substr($added['name'], 0, 64));
                $this->ddl("alter table {$phys} add unique key {$index} (".$this->list($constraint['columns']).')', "alter table {$phys} drop index {$index}");

                return;
            case 'check':
                $this->put($table);
                if (empty($added['soft'])) {
                    $this->ddl("alter table {$phys} add constraint ".Db::quote($added['phys']).' check '.$this->checkSql($table, $added['expr']), $this->dropCheck($phys, $added['phys']));
                }

                return;
            case 'fk':
                $this->fitKey($before, $table, $constraint['columns']);
                $target = $this->catalog->tables[implode('.', $added['ref'])];
                $was = $this->catalog->tables["{$table['schema']}.{$table['name']}"] = $before;
                $oldTypes = array_map(fn ($name) => $this->mysqlType($target, $target['columns'][$name]), $added['refcols']);
                $this->put($table);
                foreach ($added['refcols'] as $index => $name) {
                    if ($this->mysqlType($target, $target['columns'][$name]) !== $oldTypes[$index]) {
                        throw new SqlError("there is no unique constraint matching given keys for referenced table \"{$target['name']}\"", '42830');
                    }
                }
                $this->ddl("alter table {$phys} add ".$this->foreignSql($table, $added), "alter table {$phys} drop foreign key ".Db::quote($added['phys']));

                return;
        }
    }

    private function dropCheck(string $phys, string $name): string
    {
        return "alter table {$phys} drop ".($this->db->maria ? 'constraint' : 'check').' '.Db::quote($name);
    }

    private function dropConstraint(array $table, array $change): void
    {
        $phys = Db::quote($table['phys']);
        $key = "{$table['schema']}.{$table['name']}";
        foreach (['unique', 'checks', 'fks'] as $kind) {
            foreach ($table[$kind] as $index => $constraint) {
                if ($constraint['name'] !== $change['name']) {
                    continue;
                }
                if ($kind === 'unique') {
                    foreach ($this->catalog->incoming($key) as $other) {
                        $wanted = $other['fk']['refcols'];
                        if (array_diff($wanted, $constraint['columns']) === [] && $wanted !== $table['pk']) {
                            if (! $change['cascade']) {
                                throw new SqlError("cannot drop constraint {$constraint['name']} on table {$table['name']} because other objects depend on it", '2BP01');
                            }
                            $this->dropConstraint($this->catalog->tables["{$other['from']['schema']}.{$other['from']['name']}"], ['name' => $other['fk']['name'], 'if' => true, 'cascade' => true]);
                        }
                    }
                }
                [$sql, $undo] = match ($kind) {
                    'unique' => ["alter table {$phys} drop index ".Db::quote(substr($constraint['name'], 0, 64)), "alter table {$phys} add unique key ".Db::quote(substr($constraint['name'], 0, 64)).' ('.$this->list($constraint['columns']).')'],
                    'checks' => empty($constraint['soft']) ? [$this->dropCheck($phys, $constraint['phys']), "alter table {$phys} add constraint ".Db::quote($constraint['phys']).' check '.$this->checkSql($table, $constraint['expr'])] : [null, null],
                    'fks' => ["alter table {$phys} drop foreign key ".Db::quote($constraint['phys']), "alter table {$phys} add ".$this->foreignSql($table, $constraint)],
                };
                if ($sql !== null) {
                    $this->ddl($sql, $undo);
                }
                array_splice($table[$kind], $index, 1);
                $this->put($table);

                return;
            }
        }
        if ($change['name'] === "{$table['name']}_pkey" && $table['pk'] !== []) {
            throw SqlError::unsupported('Dropping a primary key');
        }
        if (! $change['if']) {
            throw new SqlError("constraint \"{$change['name']}\" of relation \"{$table['name']}\" does not exist", '42704');
        }
    }

    private function createIndex(array $node): void
    {
        $table = $this->must($node['table']);
        $key = $this->key($node['table']);
        $name = $node['name'] ?? $table['name'].'_'.implode('_', array_map(fn ($column) => $column['name'] ?? 'expr', $node['columns'])).'_idx';
        foreach ($this->catalog->tables as $other) {
            foreach ($other['indexes'] ?? [] as $index) {
                if ($index['name'] === $name && $other['schema'] === $table['schema']) {
                    if ($node['if']) {
                        return;
                    }
                    throw new SqlError("relation \"{$name}\" already exists", '42P07');
                }
            }
        }
        $before = $table;
        $index = ['name' => $name, 'unique' => $node['unique'], 'method' => $node['method'], 'columns' => $node['columns'], 'where' => $node['where'], 'include' => $node['include'], 'real' => false];
        foreach ($node['columns'] as $column) {
            if ($column['name'] !== null) {
                $this->columnMust($table, $column['name']);
            }
        }
        $plain = ! in_array(null, array_column($node['columns'], 'name'), true) && $node['where'] === null;
        $near = $plain && self::nears($index) && Types::kind($table['columns'][$node['columns'][0]['name']]['type']) === 'vector';
        $phys = Db::quote($table['phys']);
        $quoted = Db::quote(substr($name, 0, 64));
        if ($near || ($node['unique'] && ! $plain)) {
            // MySQL gets a hidden column that holds the expression, and is empty where the index does not apply
            $index['hidden'] = array_map(fn ($number) => '_ix_'.substr(hash('sha256', "{$key}.{$name}"), 0, 8)."_{$number}", array_keys($node['columns']));
            $index['real'] = true;
            $table['indexes'][] = $index;
            $this->put($table);
            $this->ddl("alter table {$phys} ".$this->hidden($table, $index), "alter table {$phys} ".$this->unhidden($index));

            return;
        }
        $names = array_column($node['columns'], 'name');
        $index['real'] = $plain && $node['method'] === 'btree' || $node['method'] === 'hash' && $plain;
        foreach ($names as $column) {
            if ($column !== null && in_array(Types::kind($table['columns'][$column]['type']), ['json', 'array', 'vector'], true)) {
                $index['real'] = false;
            }
        }
        $table['indexes'][] = $index;
        if ($node['unique']) {
            $this->fitKey($before, $table, $names);
        }
        $this->put($table);
        if (! $index['real']) {
            return;
        }
        $parts = array_map(function ($column) use ($table, $node) {
            $type = $this->mysqlType($table, $table['columns'][$column['name']]);
            $long = ! $node['unique'] && preg_match('/^(longtext|longblob|varchar\((\d+)\))/', $type, $m) && (! isset($m[2]) || (int) $m[2] > 191);

            return Db::quote($column['name']).($long ? '(191)' : '').($column['desc'] ? ' desc' : '');
        }, $node['columns']);
        $this->ddl("alter table {$phys} add ".($node['unique'] ? 'unique ' : '')."index {$quoted} (".implode(', ', $parts).')', "alter table {$phys} drop index {$quoted}");
    }

    /** Whether an index is one of pgvector's */
    private static function nears(array $index): bool
    {
        return in_array($index['method'], ['hnsw', 'ivfflat'], true) && count($index['columns']) === 1;
    }

    /** What makes the hidden columns of an index, and the index on them */
    private function hidden(array $table, array $index): string
    {
        $adds = [];
        foreach ($index['columns'] as $number => $column) {
            if (self::nears($index)) {
                // Sql\Near finds the distance of a row by this number, and need not read the whole vector for it
                $adds[] = 'add column '.Db::quote($index['hidden'][$number]).' bigint generated always as ('.Near::key(Db::quote($column['name'])).') stored';

                continue;
            }
            $compiler = $this->compiler();
            $scope = (new Scope)->table($table['name'], array_map(fn ($column) => $column['type'], $table['columns']), '');
            $x = $compiler->settle($compiler->expr(Parser::expression($column['expr']), $scope));
            $sql = $x->sql;
            if ($index['where'] !== null) {
                $sql = "case when {$compiler->condition(Parser::expression($index['where']), $scope)} then {$sql} end";
            }
            $type = Values::mysqlType($x->type, true, $this->db, $this->catalog->enumOf($x->type) !== null);
            $adds[] = 'add column '.Db::quote($index['hidden'][$number])." {$type} generated always as (".$compiler->inline($sql).') stored';
        }

        return implode(', ', $adds).', add '.($index['unique'] ? 'unique ' : '').'key '.Db::quote(substr($index['name'], 0, 64)).' ('.$this->list($index['hidden']).')';
    }

    private function unhidden(array $index): string
    {
        return 'drop index '.Db::quote(substr($index['name'], 0, 64)).', '.implode(', ', array_map(fn ($own) => 'drop column '.Db::quote($own), $index['hidden']));
    }

    private function uses(array $index, string $column): bool
    {
        return $this->mentions($index['where'], $column) || array_filter($index['columns'], fn ($one) => $one['name'] === $column || $this->mentions($one['expr'], $column)) !== [];
    }

    /**
     * MySQL does not change a column that a hidden one is made from, so those go before the change and come back after it.
     *
     * @return list<string> the names of the indexes
     */
    private function loosen(array $table, string $column): array
    {
        $gone = [];
        foreach ($table['indexes'] ?? [] as $index) {
            if (isset($index['hidden']) && $this->uses($index, $column)) {
                $phys = Db::quote($table['phys']);
                $this->ddl("alter table {$phys} ".$this->unhidden($index), "alter table {$phys} ".$this->hidden($table, $index));
                $gone[] = $index['name'];
            }
        }

        return $gone;
    }

    /** @param list<string> $names */
    private function fasten(string $key, array $names): void
    {
        $table = $this->catalog->tables[$key];
        foreach ($table['indexes'] ?? [] as $index) {
            if (in_array($index['name'], $names, true)) {
                $column = $table['columns'][$index['columns'][0]['name'] ?? ''] ?? null;
                if (self::nears($index) && Types::kind($column['type'] ?? '') !== 'vector') {
                    throw new SqlError("operator class \"{$index['columns'][0]['class']}\" does not accept data type {$column['type']}", '42804');
                }
                $phys = Db::quote($table['phys']);
            $this->ddl("alter table {$phys} ".$this->hidden($table, $index), "alter table {$phys} ".$this->unhidden($index));
            }
        }
    }

    private function dropIndex(array $table, array $index): void
    {
        $phys = Db::quote($table['phys']);
        $quoted = Db::quote(substr($index['name'], 0, 64));
        if (isset($index['hidden'])) {
            $this->ddl("alter table {$phys} ".$this->unhidden($index), "alter table {$phys} ".$this->hidden($table, $index));
        } elseif ($index['real']) {
            // Made again only if the script fails later, from the same description
            $parts = array_map(fn ($column) => Db::quote($column['name'] ?? '').($index['unique'] || ! str_starts_with($this->mysqlType($table, $table['columns'][$column['name']] ?? ['type' => 'integer', 'name' => '']), 'longtext') ? '' : '(191)'), $index['columns']);
            $this->ddl("alter table {$phys} drop index {$quoted}", "alter table {$phys} add ".($index['unique'] ? 'unique ' : '')."index {$quoted} (".implode(', ', $parts).')');
        }
        $table['indexes'] = array_values(array_filter($table['indexes'], fn ($other) => $other['name'] !== $index['name']));
        $this->put($table);
    }

    private function renameIndex(array $node): void
    {
        foreach ($this->catalog->tables as $key => $table) {
            foreach ($table['indexes'] ?? [] as $at => $index) {
                if ($index['name'] === $node['name'][1]) {
                    $this->ownSchema($table['schema']);
                    if ($index['real']) {
                        $phys = Db::quote($table['phys']);
                        $this->ddl("alter table {$phys} rename index ".Db::quote($index['name']).' to '.Db::quote($node['to']), "alter table {$phys} rename index ".Db::quote($node['to']).' to '.Db::quote($index['name']));
                    }
                    $this->catalog->tables[$key]['indexes'][$at]['name'] = $node['to'];

                    return;
                }
            }
        }
        if (! $node['if']) {
            throw new SqlError("relation \"{$node['name'][1]}\" does not exist", '42P01');
        }
    }

    // ------------------------------------------------------------------ policies and grants

    public const POLICY_TABLES = ['storage.objects', 'storage.buckets', 'realtime.messages'];

    private function policyTable(array $name): array
    {
        $table = $this->must($name, false);
        if (! in_array($this->key($name), self::POLICY_TABLES, true)) {
            $this->ownSchema($table['schema']);
        }

        return $table;
    }

    private function createPolicy(array $node): void
    {
        $table = $this->policyTable($node['table']);
        $key = $this->key($node['table']);
        foreach ($this->catalog->policies[$key] ?? [] as $policy) {
            if ($policy['name'] === $node['name']) {
                throw new SqlError("policy \"{$node['name']}\" for table \"{$table['name']}\" already exists", '42710');
            }
        }
        if ($node['action'] === 'insert' && $node['using'] !== null) {
            throw new SqlError('only WITH CHECK expression allowed for INSERT', '42601');
        }
        if (in_array($node['action'], ['select', 'delete'], true) && $node['check'] !== null) {
            throw new SqlError('WITH CHECK cannot be applied to SELECT or DELETE', '42601');
        }
        $policy = array_intersect_key($node, array_flip(['name', 'action', 'roles', 'permissive', 'using', 'check']));
        $policy['off'] = $this->policyProblem($table, $policy);
        $this->catalog->policies[$key][] = $policy;
        if ($policy['off'] !== null) {
            $this->keep('policy', "{$node['name']} on {$key}", '', "{$policy['off']}. Until it is written another way, it lets nobody in");
        }
    }

    /** Why a policy cannot be checked here, or null. A mistake in it is an error. */
    private function policyProblem(array $table, array $policy): ?string
    {
        foreach ([$policy['using'], $policy['check']] as $expression) {
            if ($expression === null) {
                continue;
            }
            try {
                foreach (Caller::ROLES as $role) {
                    // The conditions of a policy never depend on the values, but do on the tables it reads
                    $compiler = new Compiler($this->catalog, $this->db, new Caller($role), false);
                    $compiler->rule($expression, $table, 't');
                }
            } catch (Unsupported $problem) {
                return rtrim($problem->getMessage(), '.');
            }
        }

        return null;
    }

    private function alterPolicy(array $node): void
    {
        $table = $this->policyTable($node['table']);
        $key = $this->key($node['table']);
        foreach ($this->catalog->policies[$key] ?? [] as $index => $policy) {
            if ($policy['name'] !== $node['name']) {
                continue;
            }
            if ($node['rename'] !== null) {
                $policy['name'] = $node['rename'];
            }
            foreach (['roles', 'using', 'check'] as $part) {
                $policy[$part] = $node[$part] ?? $policy[$part];
            }
            $policy['off'] = $this->policyProblem($table, $policy);
            $this->catalog->policies[$key][$index] = $policy;

            return;
        }
        throw new SqlError("policy \"{$node['name']}\" for table \"{$table['name']}\" does not exist", '42704');
    }

    private function publication(array $node): void
    {
        if ($node['name'] !== 'supabase_realtime') {
            return;
        }
        $keys = [];
        foreach ($node['tables'] as $name) {
            $table = $this->must($name);
            if ($table['kind'] === 'view') {
                throw new SqlError("cannot add relation \"{$name[1]}\" to publication", '42809');
            }
            $keys[] = $this->key($name);
        }
        foreach ($keys as $key) {
            if ($node['do'] === 'add' && in_array($key, $this->catalog->publication, true)) {
                throw new SqlError("relation \"{$key}\" is already member of publication \"supabase_realtime\"", '42710');
            }
        }
        $this->catalog->publication = array_values(match ($node['do']) {
            'add', 'create' => array_unique([...$this->catalog->publication, ...$keys]),
            'drop' => array_diff($this->catalog->publication, $keys),
            'set' => $keys,
        });
    }

    // ------------------------------------------------------------------ functions, triggers, views

    private function keep(string $kind, string $name, string $sql, string $reason): void
    {
        $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => $item['kind'] !== $kind || $item['name'] !== $name));
        $this->catalog->stored[] = ['kind' => $kind, 'name' => $name, 'sql' => $sql, 'reason' => $reason];
    }

    private function createFunction(array $node): void
    {
        $schema = $node['name'][0] ?? 'public';
        $this->schemaMustExist($schema);
        $key = "{$schema}.{$node['name'][1]}";
        $function = array_intersect_key($node, array_flip(['args', 'returns', 'setof', 'table', 'language', 'body', 'definer', 'volatile', 'strict', 'sql']));
        $function['schema'] = $schema;
        $function['name'] = $node['name'][1];
        $function['grants'] = $this->catalog->defaultCallers($schema);
        $function['returns'] ??= count(array_filter($node['args'], fn ($arg) => $arg['mode'] !== 'in')) === 1
            ? array_values(array_filter($node['args'], fn ($arg) => $arg['mode'] !== 'in'))[0]['type'] : 'record';
        $function['off'] = null;
        try {
            $this->understand($function);
        } catch (Unsupported $problem) {
            $function['off'] = rtrim($problem->getMessage(), '.');
        }
        $inputs = array_map(fn ($arg) => $arg['type'], array_values(array_filter($node['args'], fn ($arg) => $arg['mode'] !== 'out')));
        $list = $this->catalog->functions[$key] ?? [];
        $placed = false;
        foreach ($list as $index => $other) {
            if ($this->sameArgs($other, $inputs)) {
                if (! $node['replace']) {
                    throw new SqlError("function \"{$function['name']}\" already exists with same argument types", '42723');
                }
                $function['grants'] = $other['grants'];
                $list[$index] = $function;
                $placed = true;
            }
        }
        if (! $placed) {
            $list[] = $function;
        }
        $this->catalog->functions[$key] = $list;
        $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => $item['kind'] !== 'function' || $item['name'] !== $key));
        if ($function['off'] !== null) {
            $this->keep('function', $key, $function['sql'], $function['off']);
        }
    }

    private function alterFunction(array $node): void
    {
        $key = $this->key($node['name']);
        $this->ownSchema($node['name'][0] ?? 'public');
        $list = $this->catalog->functions[$key] ?? [];
        $hits = array_keys(array_filter($list, fn ($function) => $node['types'] === null || $this->sameArgs($function, $node['types'])));
        if ($hits === []) {
            throw new SqlError("function {$node['name'][1]} does not exist", '42883');
        }
        if (count($hits) > 1) {
            throw new SqlError("function name \"{$node['name'][1]}\" is not unique", '42725');
        }
        $function = $list[$hits[0]];
        $words = '';
        if ($node['definer'] !== null) {
            $function['definer'] = $node['definer'];
            $words .= $node['definer'] ? ' security definer' : ' security invoker';
        }
        if ($node['volatile'] !== null) {
            $function['volatile'] = $node['volatile'];
            $words .= ' '.$node['volatile'];
        }
        if ($words !== '') {
            $function['sql'] = $this->withoutWords($function['sql'], $node['definer'] !== null, $node['volatile'] !== null).$words;
        }
        $from = [$function['schema'], $function['name']];
        $to = [$node['schema'] ?? $from[0], $node['to'] ?? $from[1]];
        if ($to === $from) {
            $this->catalog->functions[$key][$hits[0]] = $function;

            return;
        }
        $this->schemaMustExist($to[0]);
        $this->ownSchema($to[0]);
        $new = implode('.', $to);
        $types = array_map(fn ($arg) => $arg['type'], array_values(array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out')));
        foreach ($this->catalog->functions[$new] ?? [] as $other) {
            if ($this->sameArgs($other, $types)) {
                throw new SqlError("function {$to[1]} already exists in schema \"{$to[0]}\"", '42723');
            }
        }
        [$function['schema'], $function['name']] = $to;
        // The name stands right before the first bracket
        $tokens = Lexer::tokens($function['sql']);
        foreach ($tokens as $index => $token) {
            if ($token[0] === 'id' && in_array($token[1], ['function', 'procedure'], true)) {
                $start = $tokens[$index + 1][2];
                while ($tokens[$index][1] !== '(' || $tokens[$index][0] !== 'op') {
                    $index++;
                }
                $function['sql'] = substr($function['sql'], 0, $start).Dump::name(...$to).substr($function['sql'], $tokens[$index][2]);
                break;
            }
        }
        unset($list[$hits[0]]);
        $this->catalog->functions[$key] = array_values($list);
        if ($list === []) {
            unset($this->catalog->functions[$key]);
        }
        $this->catalog->functions[$new][] = $function;
        $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => $item['kind'] !== 'function' || $item['name'] !== $key));
        if ($function['off'] !== null) {
            $this->keep('function', $new, $function['sql'], $function['off']);
        }
        if ($list === []) {
            $this->renameCalls($from, $to);
        }
    }

    /** What stands outside the body and says how the function runs, taken out */
    private function withoutWords(string $sql, bool $security, bool $volatility): string
    {
        $tokens = Lexer::tokens($sql);
        $result = '';
        $at = 0;
        foreach ($tokens as $index => $token) {
            $length = 0;
            if ($token[0] !== 'id') {
                continue;
            }
            if ($security && $token[1] === 'security' && in_array($tokens[$index + 1][1] ?? '', ['definer', 'invoker'], true)) {
                $length = $tokens[$index + 1][2] + 7 - $token[2];
            } elseif ($volatility && in_array($token[1], ['immutable', 'stable', 'volatile'], true)) {
                $length = strlen($token[1]);
            }
            if ($length > 0) {
                $result .= substr($sql, $at, $token[2] - $at);
                $at = $token[2] + $length;
            }
        }

        return rtrim($result.substr($sql, $at), "; \n");
    }

    /** Rules, triggers, views and defaults keep working when a function they call gets another name */
    private function renameCalls(array $from, array $to): void
    {
        $change = function (?string $text) use ($from, $to): ?string {
            if ($text === null || stripos($text, $from[1]) === false) {
                return $text;
            }
            $result = '';
            $at = 0;
            $tokens = Lexer::tokens($text);
            foreach ($tokens as $index => $token) {
                if (! in_array($token[0], ['id', 'qid'], true) || $token[1] !== $from[1] || ($tokens[$index + 1][1] ?? '') !== '(' || $tokens[$index + 1][0] !== 'op') {
                    continue;
                }
                $start = $token[2];
                if (($tokens[$index - 1][0] ?? '') === 'op' && $tokens[$index - 1][1] === '.') {
                    if (($tokens[$index - 2][1] ?? '') !== $from[0]) {
                        continue;
                    }
                    $start = $tokens[$index - 2][2];
                } elseif ($from[0] !== 'public') {
                    continue;
                }
                $result .= substr($text, $at, $start - $at).Dump::name(...$to);
                $at = $tokens[$index + 1][2];
            }

            return $result.substr($text, $at);
        };
        foreach ($this->catalog->triggers as $key => $triggers) {
            foreach ($triggers as $index => $trigger) {
                if ($trigger['function'][1] === $from[1] && ($trigger['function'][0] ?? 'public') === $from[0]) {
                    $this->catalog->triggers[$key][$index]['function'] = $to;
                }
                $this->catalog->triggers[$key][$index]['when'] = $change($trigger['when']);
            }
        }
        foreach ($this->catalog->policies as $key => $policies) {
            foreach ($policies as $index => $policy) {
                foreach (['using', 'check'] as $part) {
                    $this->catalog->policies[$key][$index][$part] = $change($policy[$part]);
                }
            }
        }
        foreach ($this->catalog->tables as $key => $table) {
            if ($table['kind'] === 'view') {
                $this->catalog->tables[$key]['sql'] = $change($table['sql']);
            }
            foreach ($table['columns'] as $name => $column) {
                $this->catalog->tables[$key]['columns'][$name]['default'] = $change($column['default']);
            }
            foreach ($table['checks'] as $index => $check) {
                $this->catalog->tables[$key]['checks'][$index]['expr'] = $change($check['expr']);
            }
        }
    }

    /** Reads the whole body, so that what cannot run is known now */
    private function understand(array &$function): void
    {
        if ($function['language'] === 'sql') {
            foreach (Lexer::statements($function['body']) as $statement) {
                $node = Parser::statement($statement);
                if (! in_array($node['k'], ['select', 'set', 'values'], true)) {
                    continue;
                }
                $scope = new Scope;
                $number = 0;
                foreach ($function['args'] as $arg) {
                    $var = ['type' => $arg['type'], 'value' => null];
                    $scope->vars['$'.(++$number)] = $var;
                    if ($arg['name'] !== null) {
                        $scope->vars[$arg['name']] = $var;
                    }
                }
                $effect = $node['k'] === 'select' && $node['from'] === [] && count($node['items']) === 1 && $node['items'][0]['e']['k'] === 'func'
                    && in_array($node['items'][0]['e']['schema'], ['realtime', 'cron', 'net'], true);
                if ($effect) {
                    continue;
                }
                try {
                    $compiler = $this->compiler();
                    $compiler->callFunction = fn (array $called) => new X('null', $called['returns'] === 'void' ? 'text' : $called['returns'], true);
                    $compiler->select($node, $scope);
                } catch (Unsupported $problem) {
                    throw $problem;
                } catch (SqlError) {
                    // A table may be made later in the script. The first call says so if it is not.
                }
            }

            return;
        }
        if ($function['language'] !== 'plpgsql') {
            throw SqlError::unsupported("A function in the language {$function['language']}");
        }
        $body = PlParser::body($function['body']);
        if ($body['vars'] === [] && $body['catch'] === [] && count($body['do']) === 1 && $body['do'][0]['s'] === 'return' && $body['do'][0]['e'] !== null && $function['returns'] !== 'trigger') {
            $function['inline'] = $body['do'][0]['e'];
        }
    }

    private function renameTrigger(array $node): void
    {
        $key = $this->key($node['table']);
        $table = $this->must($node['table'], false);
        if (! in_array($key, ['auth.users', 'storage.objects', 'storage.buckets'], true)) {
            $this->ownSchema($table['schema']);
        }
        $names = array_column($this->catalog->triggers[$key] ?? [], 'name');
        if (in_array($node['to'], $names, true)) {
            throw new SqlError("trigger \"{$node['to']}\" for relation \"{$table['name']}\" already exists", '42710');
        }
        $index = array_search($node['name'], $names, true);
        if ($index === false) {
            throw new SqlError("trigger \"{$node['name']}\" for table \"{$table['name']}\" does not exist", '42704');
        }
        // They run in the order of their names
        $list = array_values($this->catalog->triggers[$key]);
        $list[$index]['name'] = $node['to'];
        usort($list, fn ($a, $b) => strcmp($a['name'], $b['name']));
        $this->catalog->triggers[$key] = $list;
    }

    private function createTrigger(array $node): void
    {
        $table = $this->must($node['table'], false);
        $key = $this->key($node['table']);
        // Triggers on auth.users are how apps make a profile for each new person
        if (! in_array($key, ['auth.users', 'storage.objects', 'storage.buckets'], true)) {
            $this->ownSchema($table['schema']);
        }
        $name = $this->key($node['function']);
        if (! isset($this->catalog->functions[$name]) && ! in_array($node['function'][1], ['moddatetime', 'http_request'], true)) {
            throw new SqlError("function {$node['function'][1]}() does not exist", '42883');
        }
        $list = $this->catalog->triggers[$key] ?? [];
        foreach ($list as $index => $trigger) {
            if ($trigger['name'] === $node['name']) {
                if (! $node['replace']) {
                    throw new SqlError("trigger \"{$node['name']}\" for relation \"{$table['name']}\" already exists", '42710');
                }
                unset($list[$index]);
            }
        }
        if (in_array('truncate', $node['events'], true)) {
            throw SqlError::unsupported('A trigger on TRUNCATE');
        }
        $list[] = array_intersect_key($node, array_flip(['name', 'timing', 'events', 'columns', 'each', 'when', 'function', 'args'])) + ['enabled' => true];
        $this->catalog->triggers[$key] = array_values($list);
    }

    private function createView(array $node): void
    {
        $schema = $node['name'][0] ?? 'public';
        $this->schemaMustExist($schema);
        $key = "{$schema}.{$node['name'][1]}";
        $there = $this->catalog->tables[$key] ?? null;
        if ($there !== null) {
            if ($node['if']) {
                return;
            }
            if (! $node['replace'] || $there['kind'] !== 'view') {
                throw new SqlError("relation \"{$node['name'][1]}\" already exists", '42P07');
            }
        }
        $query = $this->compiler()->select($node['q']);
        $columns = [];
        $sql = $node['sql'];
        foreach (array_keys($query['cols']) as $index => $name) {
            $as = $node['columns'][$index] ?? $name;
            $columns[$as] = ['name' => $as, 'type' => $query['cols'][$name], 'nullable' => true, 'default' => null, 'identity' => null, 'generated' => null];
        }
        if ($node['columns'] !== null) {
            $sql = 'select * from ('.$sql.') as v ('.implode(', ', array_map(Db::quote(...), array_keys($columns))).')';
        }
        $this->put([
            'schema' => $schema, 'name' => $node['name'][1], 'phys' => '', 'kind' => 'view', 'columns' => $columns, 'pk' => [], 'unique' => [], 'fks' => [],
            'checks' => [], 'indexes' => [], 'rls' => false, 'rowid' => false, 'comment' => null, 'sql' => $sql, 'materialized' => $node['materialized'],
        ] + ($node['options'] === [] || $node['materialized'] ? [] : ['options' => $node['options']]));
        $this->catalog->grants[$key] ??= array_map(fn ($rights) => array_values(array_intersect($rights, ['select'])), $this->catalog->defaultRights($schema));
    }

    private const EXTENSIONS = ['pgcrypto', 'uuid-ossp', 'pg_cron', 'pg_net', 'moddatetime', 'citext', 'pgjwt', 'plpgsql', 'supabase_vault', 'pg_stat_statements', 'pg_graphql', 'vector', 'pgmq', 'http'];

    public static function queues(): string
    {
        return preg_replace('/^--.*$/m', '', (string) file_get_contents(dirname(__DIR__, 2).'/resources/pgmq.sql'));
    }

    private function createExtension(array $node): void
    {
        $this->catalog->extensions[$node['name']] = ['schema' => $node['schema']];
        if ($node['name'] === 'pgmq' && ! isset($this->catalog->functions['pgmq.create'])) {
            $was = $this->system;
            $this->system = true;
            try {
                foreach (Lexer::statements(self::queues()) as $statement) {
                    $this->step(Parser::statement($statement));
                }
            } finally {
                $this->system = $was;
            }
        }
        if (! in_array($node['name'], self::EXTENSIONS, true)) {
            $this->keep('extension', $node['name'], '', 'This extension needs Postgres');
        }
    }

    private function createSequence(array $node): void
    {
        $this->schemaMustExist($node['name'][0] ?? 'public');
        $key = $this->key($node['name']);
        if (isset($this->catalog->sequences[$key])) {
            if ($node['if']) {
                return;
            }
            throw new SqlError("relation \"{$node['name'][1]}\" already exists", '42P07');
        }
        $this->catalog->sequences[$key] = $node['start'];
        if (! $this->dry) {
            $name = $this->db->literal($key);
            $table = $this->project->table('socket.sequences');
            // A sequence of this name that was dropped left its number, and it comes back if this script is undone
            $left = $this->db->value("select value from {$table} where name = {$name}");
            $this->ddl("insert into {$table} (name, value) values ({$name}, ".($node['start'] - 1).') on duplicate key update value = '.($node['start'] - 1),
                $left === null ? "delete from {$table} where name = {$name}" : "update {$table} set value = ".(int) $left." where name = {$name}");
        }
    }

    private function comment(array $node): void
    {
        if ($node['on'] === 'table' || $node['on'] === 'view') {
            $table = $this->must($node['name']);
            $table['comment'] = $node['text'];
            $this->put($table);
        } elseif ($node['on'] === 'column') {
            $name = array_pop($node['name']);
            $table = $this->must(count($node['name']) > 1 ? $node['name'] : [null, $node['name'][0]]);
            $this->columnMust($table, $name);
            $table['columns'][$name]['comment'] = $node['text'];
            $this->put($table);
        } elseif ($node['on'] === 'schema') {
            if (Catalog::isClosed($node['name']) && ! $this->system) {
                return;
            }
            $this->schemaMustExist($node['name']);
            unset($this->catalog->comments[$node['name']]);
            if ($node['text'] !== null && $node['name'] !== 'public') {
                $this->catalog->comments[$node['name']] = $node['text'];
            }
        }
    }

    // ------------------------------------------------------------------ drop

    private function drop(array $node): void
    {
        foreach ($node['names'] as $name) {
            $key = $this->key($name);
            $gone = fn (string $what) => $node['if'] ? null : throw new SqlError("{$what} \"{$name[1]}\" does not exist", in_array($what, ['table', 'view', 'index', 'sequence'], true) ? '42P01' : ($what === 'schema' ? '3F000' : '42704'));
            switch ($node['kind']) {
                case 'table':
                case 'view':
                    if (! isset($this->catalog->tables[$key])) {
                        $gone($node['kind']);
                        break;
                    }
                    $table = $this->must($name);
                    if (($table['kind'] === 'view') !== ($node['kind'] === 'view')) {
                        throw new SqlError("\"{$name[1]}\" is not a {$node['kind']}", '42809');
                    }
                    $this->dropTable($table, $node['cascade'], array_map($this->key(...), $node['names']));
                    break;
                case 'schema':
                    $this->dropSchema($name[1], $node);
                    break;
                case 'type':
                    if (isset($this->catalog->composites[$key])) {
                        unset($this->catalog->composites[$key], $this->catalog->types[$key]);
                        break;
                    }
                    if (! isset($this->catalog->enums[$key])) {
                        $gone('type');
                        break;
                    }
                    foreach ($this->catalog->tables as $table) {
                        foreach ($table['columns'] as $column) {
                            if (in_array(Types::element($column['type']) ?? $column['type'], [$name[1], $key], true)) {
                                throw new SqlError("cannot drop type {$name[1]} because other objects depend on it", '2BP01', "column {$column['name']} of table {$table['name']} depends on type {$name[1]}");
                            }
                        }
                    }
                    unset($this->catalog->enums[$key]);
                    break;
                case 'function':
                case 'procedure':
                case 'routine':
                    $this->ownSchema($name[0] ?? 'public');
                    $list = $this->catalog->functions[$key] ?? [];
                    $left = array_values(array_filter($list, fn ($function) => isset($name[2]) && ! $this->sameArgs($function, $name[2])));
                    if (count($left) === count($list)) {
                        $gone('function');
                        break;
                    }
                    if ($left === []) {
                        foreach ($this->catalog->triggers as $table => $triggers) {
                            foreach ($triggers as $trigger) {
                                if ($this->key($trigger['function']) === $key && ! $node['cascade']) {
                                    throw new SqlError("cannot drop function {$name[1]}() because other objects depend on it", '2BP01', "trigger {$trigger['name']} on table {$table} depends on function {$name[1]}()");
                                }
                            }
                            $this->catalog->triggers[$table] = array_values(array_filter($triggers, fn ($trigger) => $this->key($trigger['function']) !== $key));
                        }
                        unset($this->catalog->functions[$key]);
                    } else {
                        $this->catalog->functions[$key] = $left;
                    }
                    $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => $item['kind'] !== 'function' || $item['name'] !== $key));
                    break;
                case 'policy':
                case 'trigger':
                    $table = $this->key($node['table']);
                    if (! isset($this->catalog->tables[$table])) {
                        if (! $node['if']) {
                            throw new SqlError("relation \"{$node['table'][1]}\" does not exist", '42P01');
                        }
                        break;
                    }
                    $part = $node['kind'] === 'policy' ? 'policies' : 'triggers';
                    $node['kind'] === 'policy' ? $this->policyTable($node['table']) : (in_array($table, ['auth.users', 'storage.objects', 'storage.buckets'], true) || $this->must($node['table']));
                    $list = $this->catalog->{$part}[$table] ?? [];
                    $left = array_values(array_filter($list, fn ($item) => $item['name'] !== $name[1]));
                    if (count($left) === count($list)) {
                        $gone($node['kind']);
                    }
                    $this->catalog->{$part}[$table] = $left;
                    $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => $item['kind'] !== $node['kind'] || $item['name'] !== "{$name[1]} on {$table}"));
                    break;
                case 'index':
                    $found = false;
                    foreach ($this->catalog->tables as $table) {
                        foreach ($table['indexes'] ?? [] as $index) {
                            if ($index['name'] === $name[1] && $table['schema'] === ($name[0] ?? 'public')) {
                                $this->ownSchema($table['schema']);
                                $this->dropIndex($table, $index);
                                $found = true;
                            }
                        }
                    }
                    $found || $gone('index');
                    break;
                case 'extension':
                    if ($name[1] === 'pgmq' && isset($this->catalog->extensions['pgmq'])) {
                        $this->step(Parser::statement('drop schema pgmq cascade'));
                    }
                    unset($this->catalog->extensions[$name[1]]);
                    break;
                case 'sequence':
                    if (isset($this->catalog->sequences[$key])) {
                        unset($this->catalog->sequences[$key]);
                    } else {
                        $gone('sequence');
                    }
                    break;
            }
        }
    }

    /** @param list<string> $together other tables that go in the same statement */
    private function dropTable(array $table, bool $cascade, array $together = []): void
    {
        $key = "{$table['schema']}.{$table['name']}";
        foreach ($this->catalog->incoming($key) as $other) {
            $from = "{$other['from']['schema']}.{$other['from']['name']}";
            if ($from === $key) {
                continue;
            }
            if (! $cascade && ! in_array($from, $together, true)) {
                throw new SqlError("cannot drop table {$table['name']} because other objects depend on it", '2BP01', "constraint {$other['fk']['name']} on table {$other['from']['name']} depends on table {$table['name']}", 'Use DROP ... CASCADE to drop the dependent objects too.');
            }
            $this->dropConstraint($this->catalog->tables[$from], ['name' => $other['fk']['name'], 'if' => true, 'cascade' => true]);
        }
        foreach ($this->catalog->tables as $name => $view) {
            if ($view['kind'] === 'view' && $name !== $key && $this->mentions($view['sql'], $table['name'])) {
                if (! $cascade && ! in_array($name, $together, true)) {
                    throw new SqlError("cannot drop {$table['kind']} {$table['name']} because other objects depend on it", '2BP01', "view {$view['name']} depends on {$table['name']}");
                }
                $this->dropTable($view, true);
            }
        }
        if ($table['kind'] === 'table') {
            $aside = $this->spare('gone');
            $this->ddl('rename table '.Db::quote($table['phys']).' to '.Db::quote($aside), 'rename table '.Db::quote($aside).' to '.Db::quote($table['phys']));
            // Its own foreign keys must not hold on to other tables that go as well
            foreach ($table['fks'] as $foreign) {
                $moved = ['phys' => $aside] + $table;
                if (isset($this->catalog->tables[implode('.', $foreign['ref'])]) || $foreign['ref'] === [$table['schema'], $table['name']]) {
                    $this->catalog->tables[$key] = $moved;
                    $this->ddl('alter table '.Db::quote($aside).' drop foreign key '.Db::quote($foreign['phys']), 'alter table '.Db::quote($aside).' add '.$this->foreignSql($moved, $foreign));
                }
            }
            $this->after('drop table if exists '.Db::quote($aside));
        }
        unset($this->catalog->tables[$key], $this->catalog->policies[$key], $this->catalog->grants[$key], $this->catalog->columnGrants[$key], $this->catalog->triggers[$key]);
        // The counter of a serial column goes with its table, unless another column counts with it
        foreach (array_keys($table['columns']) as $column) {
            $counter = "{$key}_{$column}_seq";
            if (isset($this->catalog->sequences[$counter]) && ! array_filter($this->catalog->tables, fn ($other) => array_filter($other['columns'], fn ($one) => str_contains((string) ($one['default'] ?? ''), "{$table['name']}_{$column}_seq")))) {
                unset($this->catalog->sequences[$counter]);
            }
        }
        $this->catalog->publication = array_values(array_diff($this->catalog->publication, [$key]));
        $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => ! str_ends_with($item['name'], " on {$key}")));
    }

    private function dropSchema(string $name, array $node): void
    {
        if (! in_array($name, $this->catalog->schemas, true)) {
            if ($node['if']) {
                return;
            }
            throw new SqlError("schema \"{$name}\" does not exist", '3F000');
        }
        $this->ownSchema($name);
        unset($this->catalog->comments[$name], $this->catalog->defaults[$name]);
        $tables = $this->catalog->of($name);
        $functions = array_filter(array_keys($this->catalog->functions), fn ($key) => str_starts_with($key, "{$name}."));
        if (! $node['cascade'] && ($tables !== [] || $functions !== [])) {
            throw new SqlError("cannot drop schema {$name} because other objects depend on it", '2BP01', hint: 'Use DROP ... CASCADE to drop the dependent objects too.');
        }
        foreach ($tables as $table) {
            if (isset($this->catalog->tables["{$name}.{$table['name']}"])) {
                $this->dropTable($this->catalog->tables["{$name}.{$table['name']}"], true);
            }
        }
        foreach ($functions as $key) {
            unset($this->catalog->functions[$key]);
        }
        foreach (['enums', 'types', 'composites', 'sequences'] as $part) {
            $this->catalog->{$part} = array_filter($this->catalog->{$part}, fn ($key) => ! str_starts_with($key, "{$name}."), ARRAY_FILTER_USE_KEY);
        }
        if ($name !== 'public') {
            $this->catalog->schemas = array_values(array_diff($this->catalog->schemas, [$name]));
            unset($this->catalog->usage[$name]);
        }
    }

    public function catalog(): Catalog
    {
        return $this->catalog;
    }

    public function isDry(): bool
    {
        return $this->dry;
    }

    /** For an import: rows arrive table by table, in no order a foreign key would accept */
    public function withoutForeignKeys(callable $work): void
    {
        $this->db->run('set foreign_key_checks = 0');
        try {
            $work();
        } finally {
            $this->db->run('set foreign_key_checks = 1');
        }
    }
}
