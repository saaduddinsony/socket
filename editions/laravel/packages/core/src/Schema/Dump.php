<?php

namespace Socket\Core\Schema;

use Socket\Core\Db\Db;

/** Writes what a project holds as Postgres SQL, so that it can move to any other Socket install. */
final class Dump
{
    public function __construct(private Catalog $catalog) {}

    public static function name(string $schema, string $name): string
    {
        return self::id($schema).'.'.self::id($name);
    }

    public static function id(string $name): string
    {
        return preg_match('/^[a-z_][a-z0-9_]*$/', $name) && ! in_array($name, ['user', 'order', 'table', 'group', 'select', 'default', 'all', 'end', 'desc', 'asc', 'check', 'column', 'constraint', 'limit', 'offset', 'primary', 'references', 'to', 'when', 'where', 'unique', 'grant', 'from', 'for', 'do', 'in', 'is', 'as', 'on', 'or', 'and', 'not', 'null', 'true', 'false', 'both', 'case', 'cast', 'create', 'distinct', 'else', 'except', 'foreign', 'having', 'into', 'leading', 'only', 'placing', 'returning', 'some', 'then', 'trailing', 'union', 'using', 'variadic', 'window', 'with', 'array', 'analyse', 'analyze', 'any', 'collate', 'current_date', 'current_role', 'current_time', 'current_timestamp', 'current_user', 'deferrable', 'fetch', 'initially', 'intersect', 'lateral', 'localtime', 'localtimestamp', 'session_user', 'symmetric', 'asymmetric'], true)
            ? $name : Db::quote($name);
    }

    public static function text(string $value): string
    {
        return "'".str_replace("'", "''", $value)."'";
    }

    /** @param list<string> $names */
    private static function list(array $names): string
    {
        return implode(', ', array_map(self::id(...), $names));
    }

    public function type(string $type): string
    {
        $list = str_ends_with($type, '[]');
        $element = $list ? substr($type, 0, -2) : $type;
        if ($this->catalog->enumOf($element) !== null) {
            [$schema, $name] = str_contains($element, '.') ? explode('.', $element, 2) : ['public', $element];

            return self::name($schema, $name).($list ? '[]' : '');
        }

        return $type;
    }

    public function column(array $column): string
    {
        $sql = self::id($column['name']).' '.$this->type($column['type']).(isset($column['collation']) ? " collate {$column['collation']}" : '');
        if ($column['generated'] !== null) {
            return $sql." generated always as ({$column['generated']}) stored";
        }
        if ($column['identity'] !== null) {
            $sql .= " generated {$column['identity']} as identity".(isset($column['counts']) ? " ({$column['counts']})" : '');
        } elseif ($column['default'] !== null) {
            $sql .= " default {$column['default']}";
        }

        return $sql.($column['nullable'] ? '' : ' not null');
    }

    /** @param bool $identity false for the Postgres in the dashboard, which only looks at the shape */
    public function table(array $table, bool $identity = true): string
    {
        if ($table['kind'] === 'view') {
            // Here a view never shows more than its reader may see in the tables. Elsewhere that has to be said, or it shows everything.
            $options = $identity && empty($table['materialized']) ? ' with ('.implode(', ', ['security_invoker = true', ...$table['options'] ?? []]).')' : '';

            return 'create '.(empty($table['materialized']) ? '' : 'materialized ').'view '.self::name($table['schema'], $table['name']).$options.' as '.rtrim($table['sql'], "; \n").';';
        }
        if ($identity && isset($table['within'])) {
            [$schema, $name, $bound] = $table['within'];

            return 'create table '.self::name($table['schema'], $table['name']).' partition of '.self::name($schema, $name)." {$bound}".(isset($table['parted']) ? " partition by {$table['parted']}" : '').';';
        }
        $lines = array_map(fn ($column) => '  '.$this->column($identity ? $column : ['identity' => null, 'nullable' => $column['nullable'] && $column['identity'] === null] + $column), array_values($table['columns']));
        if ($table['pk'] !== []) {
            $lines[] = '  constraint '.self::id($table['pk_is']['name'] ?? "{$table['name']}_pkey").' '.($table['pk_is']['def'] ?? 'primary key ('.self::list($table['pk']).')');
        }
        foreach ($table['unique'] as $unique) {
            $lines[] = '  constraint '.self::id($unique['name']).' '.($unique['def'] ?? 'unique ('.self::list($unique['columns']).')');
        }
        foreach ($table['checks'] as $check) {
            if (! $identity || ! isset($check['unchecked'])) {
                $lines[] = '  constraint '.self::id($check['name']).' '.self::check($check);
            }
        }

        return 'create table '.self::name($table['schema'], $table['name'])." (\n".implode(",\n", $lines)."\n)".($identity && isset($table['parted']) ? " partition by {$table['parted']}" : '').';';
    }

    public static function check(array $check): string
    {
        return "CHECK ({$check['expr']})".(isset($check['alone']) ? ' no inherit' : '');
    }

    public static function foreign(array $foreign): string
    {
        return 'foreign key ('.self::list($foreign['columns']).') references '.self::name(...$foreign['ref']).' ('.self::list($foreign['refcols']).')'.(isset($foreign['full']) ? ' match full' : '')
            .($foreign['update'] === 'no action' ? '' : " on update {$foreign['update']}").($foreign['delete'] === 'no action' ? '' : " on delete {$foreign['delete']}".(isset($foreign['only']) ? ' ('.self::list($foreign['only']).')' : '')).($foreign['late'] ?? '');
    }

    public static function index(array $table, array $index): string
    {
        if (isset($index['def'])) {
            return $index['def'];
        }
        $columns = array_map(fn ($column) => ($column['name'] !== null ? self::id($column['name']) : "({$column['expr']})").(empty($column['class']) ? '' : " {$column['class']}").($column['desc'] ? ' desc' : ''), $index['columns']);

        return 'create '.($index['unique'] ? 'unique ' : '').'index '.self::id($index['name']).' on '.self::name($table['schema'], $table['name'])." using {$index['method']} (".implode(', ', $columns).')'
            .(empty($index['include']) ? '' : ' include ('.self::list($index['include']).')').($index['where'] === null ? '' : " where ({$index['where']})");
    }

    public static function trigger(string $table, array $trigger): string
    {
        $events = array_map(fn ($event) => $event === 'update' && $trigger['columns'] !== [] ? 'update of '.self::list($trigger['columns']) : $event, $trigger['events']);
        $name = self::id($trigger['name']);
        $function = self::name($trigger['function'][0] ?? 'public', $trigger['function'][1]);
        $sql = "create trigger {$name} {$trigger['timing']} ".implode(' or ', $events)." on {$table} for each {$trigger['each']}"
            .($trigger['when'] === null ? '' : " when ({$trigger['when']})")." execute function {$function}(".implode(', ', array_map(fn ($one) => self::text($one), $trigger['args'])).');';

        return $sql.($trigger['enabled'] ? '' : "\nalter table {$table} disable trigger {$name};").(isset($trigger['mode']) ? "\nalter table {$table} enable ".($trigger['mode'] === 'A' ? 'always' : 'replica')." trigger {$name};" : '');
    }

    public static function policy(array $table, array $policy): string
    {
        return 'create policy '.self::id($policy['name']).' on '.self::name($table['schema'], $table['name'])."\n  as ".($policy['permissive'] ? 'permissive' : 'restrictive')." for {$policy['action']} to "
            .($policy['roles'] === [] ? 'public' : self::list($policy['roles']))
            .($policy['using'] === null ? '' : "\n  using (".self::bracketed($policy['using']).')').($policy['check'] === null ? '' : "\n  with check (".self::bracketed($policy['check']).')').';';
    }

    public static function isQuery(string $text): bool
    {
        return preg_match('/^(select|with|values|table)[\s(]/i', $text) === 1;
    }

    /** "(select is_admin())" lost its brackets in backups and bundles of packages before 40 */
    private static function bracketed(string $text): string
    {
        return self::isQuery(ltrim($text)) ? "({$text})" : $text;
    }

    public static function arguments(array $function, bool $defaults = false): string
    {
        return implode(', ', array_map(fn ($arg) => ($arg['mode'] === 'in' ? '' : "{$arg['mode']} ").($arg['name'] === null ? '' : self::id($arg['name']).' ').$arg['type'].($defaults && $arg['default'] !== null ? " default {$arg['default']}" : ''), $function['args']));
    }

    /**
     * Everything as separate statements, Socket's own tables included, for a Postgres that is only
     * asked about the schema. The helper functions there have no bodies of their own.
     *
     * @return list<string>
     */
    public function everything(bool $whole = true): array
    {
        if (! $whole) {
            return (new self(self::shape($this->catalog)))->everything();
        }
        $first = ['create role anon nologin', 'create role authenticated nologin', 'create role service_role nologin bypassrls', 'create role authenticator nologin', 'create schema if not exists extensions', 'create schema auth', 'create schema storage', 'create schema realtime', 'set check_function_bodies = off',
            "create function auth.uid() returns uuid language sql stable as 'select null::uuid'", "create function auth.role() returns text language sql stable as 'select null::text'", "create function auth.email() returns text language sql stable as 'select null::text'", "create function auth.jwt() returns jsonb language sql stable as 'select null::jsonb'",
            "create function storage.foldername(name text) returns text[] language sql immutable as 'select null::text[]'", "create function storage.filename(name text) returns text language sql immutable as 'select null::text'", "create function storage.extension(name text) returns text language sql immutable as 'select null::text'", "create function realtime.topic() returns text language sql stable as 'select null::text'",
            'create schema if not exists supabase_functions', "create function supabase_functions.http_request() returns trigger language plpgsql as 'begin return new; end'", 'create publication supabase_realtime'];
        // Types of extensions that the browser's Postgres does not have look right there, and that is enough
        $used = [];
        foreach ($this->catalog->tables as $table) {
            foreach ($table['columns'] as $column) {
                $used[] = \Socket\Core\Sql\Types::base(str_replace('[]', '', $column['type']));
            }
        }
        foreach (array_intersect(['vector', 'halfvec', 'sparsevec', 'citext', 'ltree', 'hstore', 'geometry', 'geography'], $used) as $type) {
            array_push($first, "create type extensions.{$type}", "create function extensions.{$type}_in(cstring) returns extensions.{$type} language internal immutable strict as 'textin'", "create function extensions.{$type}_out(extensions.{$type}) returns cstring language internal immutable strict as 'textout'",
                "create type extensions.{$type} (input = extensions.{$type}_in, output = extensions.{$type}_out, typmod_in = varchartypmodin, typmod_out = varchartypmodout, internallength = variable)");
        }
        $first[] = 'set search_path = public, extensions';
        $schemas = array_values(array_unique(['auth', 'storage', 'realtime', 'cron', 'net', 'vault', 'ai', 'supabase_migrations', 'public', ...$this->catalog->schemas]));
        $statements = array_map(fn ($part) => trim($part), \Socket\Core\Sql\Lexer::statements($this->sql(array_values(array_diff($schemas, ['socket'])), true)));
        $last = array_map(function (string $key) {
            return 'alter publication supabase_realtime add table '.self::name(...explode('.', $key, 2));
        }, $this->catalog->publication);

        $callers = array_diff($this->catalog->defaultCallers('public'), ['public']);
        foreach ($this->catalog->defaultRights('public') as $role => $rights) {
            $start = 'alter default privileges for role postgres in schema public grant';
            if ($rights !== []) {
                array_push($last, "{$start} ".implode(', ', $rights)." on tables to {$role}", "{$start} usage, select on sequences to {$role}");
            }
            if (in_array($role, $callers, true)) {
                $last[] = "{$start} execute on functions to {$role}";
            }
        }

        return [...$first, ...array_values(array_filter($statements)), ...$last];
    }

    /**
     * The same schema without what its owner wrote as a program: the bodies of functions, and what triggers
     * hand to them. The header of a webhook stands there, and often holds a key.
     */
    private static function shape(Catalog $catalog): Catalog
    {
        $shape = clone $catalog;
        foreach ($shape->triggers as $table => $triggers) {
            foreach ($triggers as $at => $trigger) {
                $hook = $trigger['function'] === ['supabase_functions', 'http_request'];
                $shape->triggers[$table][$at] = ['when' => null, 'args' => array_map(fn ($place, $value) => $hook && $place === 1 ? $value : '', array_keys($trigger['args']), $trigger['args'])] + $trigger;
            }
        }
        foreach ($shape->functions as $name => $overloads) {
            foreach ($overloads as $at => $function) {
                $shape->functions[$name][$at]['sql'] = self::heading($function['sql']);
            }
            $shape->functions[$name] = array_values(array_filter($shape->functions[$name], fn ($function) => $function['sql'] !== null));
        }

        return $shape;
    }

    /** A function without its body, its comments and the settings it runs with. @return ?string null when it is written in a way that has no such place */
    private static function heading(string $sql): ?string
    {
        $parts = [];
        $emptied = false;
        $tokens = \Socket\Core\Sql\Lexer::tokens($sql);
        foreach ($tokens as $at => [$type, $value, $from, $to]) {
            if ($type === 'end') {
                break;
            }
            $before = $tokens[$at - 1] ?? null;
            $body = $before !== null && $before[0] === 'id' && $before[1] === 'as' && ! in_array($type, ['id', 'qid', 'op'], true);
            $emptied = $emptied || $body;
            $parts[] = $body ? "''" : substr($sql, $from, $to - $from);
        }

        return $emptied ? implode(' ', $parts) : null;
    }

    /** Uses up numbers until the next table gets the one it has here */
    private static function number(array $table): string
    {
        return "do $$ begin while pg_nextoid('pg_catalog.pg_class', 'oid', 'pg_catalog.pg_class_oid_index')::bigint < ".($table['oid'] - 1).' loop end loop; end $$;';
    }

    /** How many tables a part stands below */
    private function depth(array $table): int
    {
        $above = isset($table['within']) ? $this->catalog->tables["{$table['within'][0]}.{$table['within'][1]}"] ?? null : null;

        return $above === null ? 0 : 1 + $this->depth($above);
    }

    /** @var list<string> materialized views that nobody may read yet, because of $closeKept */
    public array $closed = [];

    /** @var list<string> the statements that sql() leaves out with $afterRows, because the rows come first */
    public array $late = [];

    /** @param list<string> $schemas @param bool $numbered with the numbers of the tables too, for a Postgres in the dashboard */
    public function sql(array $schemas, bool $numbered = false, bool $afterRows = false, bool $closeKept = false): string
    {
        $sql = [];
        foreach ($schemas as $schema) {
            $sql[] = 'create schema if not exists '.self::id($schema).';';
            $sql[] = 'grant usage on schema '.self::id($schema).' to '.implode(', ', [...$schema === 'public' ? ['anon', 'authenticated'] : $this->catalog->usage[$schema] ?? ['anon', 'authenticated'], 'service_role']).';';
            if (isset($this->catalog->comments[$schema])) {
                $sql[] = 'comment on schema '.self::id($schema).' is '.self::text($this->catalog->comments[$schema]).';';
            }
        }
        $in = fn (string $key) => in_array(explode('.', $key, 2)[0], $schemas, true);
        foreach ($this->sorted($this->catalog->enums) as $key => $values) {
            if ($in($key)) {
                $sql[] = 'create type '.self::name(...explode('.', $key, 2)).' as enum ('.implode(', ', array_map(self::text(...), $values)).');';
            }
        }
        foreach ($this->catalog->types as $key => $text) {
            if ($in($key)) {
                $sql[] = "{$text};";
            }
        }
        foreach ($this->sorted($this->catalog->sequences) as $key => $start) {
            if ($in($key)) {
                $sql[] = 'create sequence '.self::name(...explode('.', $key, 2))." start with {$start};";
            }
        }
        $functions = [];
        foreach ($this->sorted($this->catalog->functions) as $key => $overloads) {
            foreach ($in($key) ? $overloads : [] as $function) {
                $text = rtrim($function['sql'], "; \n").';';
                if (! in_array('public', $function['grants'], true)) {
                    $name = self::name($function['schema'], $function['name']).'('.implode(', ', array_map(fn ($arg) => $arg['type'], array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out'))).')';
                    $text .= "\nrevoke execute on function {$name} from public, anon, authenticated;";
                    $roles = array_intersect(['anon', 'authenticated'], $function['grants']);
                    $text .= $roles === [] ? '' : "\ngrant execute on function {$name} to ".implode(', ', $roles).';';
                }
                $functions[] = $text;
            }
        }
        $tables = array_filter($this->sorted($this->catalog->tables), fn ($table) => in_array($table['schema'], $schemas, true) && $table['kind'] === 'table');
        // The body of a function may name a table that comes later
        if ($functions !== []) {
            $sql[] = 'set check_function_bodies = off;';
        }
        $after = array_filter($functions, fn ($text) => preg_match('/returns\s+(setof\s+)?(?:"?\w+"?\.)?"?('.implode('|', array_map(fn ($table) => preg_quote($table['name'], '/'), $tables) ?: ['\0']).')"?\b/i', $text));
        array_push($sql, ...array_diff($functions, $after));
        if ($numbered) {
            uasort($tables, fn ($a, $b) => $a['oid'] <=> $b['oid']);
        }
        // A table comes before its parts
        $numbered || uasort($tables, fn ($a, $b) => $this->depth($a) <=> $this->depth($b));
        // What a part has from its table comes with the table
        $own = fn (array $items) => array_filter($items, fn ($item) => ! isset($item['above']));
        foreach ($tables as $table) {
            if ($numbered) {
                $sql[] = self::number($table);
            }
            $sql[] = $this->table($table, ! $numbered);
        }
        foreach ($numbered ? $tables : [] as $table) {
            foreach ($table['columns'] as $column) {
                if ($column['identity'] !== null) {
                    $sql[] = 'alter table '.self::name($table['schema'], $table['name']).' alter column '.self::id($column['name'])." add generated {$column['identity']} as identity;";
                }
            }
        }
        array_push($sql, ...$after);
        foreach ($tables as $table) {
            foreach ($own($table['indexes']) as $index) {
                $sql[] = self::index($table, $index).';';
            }
        }
        $this->late = [];
        foreach ($tables as $table) {
            $add = fn (array $item, string $text) => 'alter table '.self::name($table['schema'], $table['name']).' add constraint '.self::id($item['name'])." {$text}".(isset($item['unchecked']) ? ' not valid' : '').';';
            foreach ($numbered ? [] : $own($table['excludes'] ?? []) as $item) {
                $sql[] = $add($item, $item['def']);
            }
            $links = array_map(fn ($one) => [$one, self::foreign($one)], $own($table['fks']));
            $checks = $numbered ? [] : array_map(fn ($one) => [$one, self::check($one)], array_filter($own($table['checks']), fn ($one) => isset($one['unchecked'])));
            // Somebody said that these don't hold for the rows that were there, so they come after the rows
            foreach ([...$links, ...$checks] as [$item, $text]) {
                isset($item['unchecked']) && $afterRows ? $this->late[] = $add($item, $text) : $sql[] = $add($item, $text);
            }
        }
        // Views may stand on each other, so they come in the order they were made
        foreach ($this->catalog->tables as $table) {
            if ($table['kind'] === 'view' && in_array($table['schema'], $schemas, true)) {
                $sql[] = $this->table($table);
            }
        }
        foreach ($this->sorted($this->catalog->tables) as $key => $table) {
            if (! in_array($table['schema'], $schemas, true)) {
                continue;
            }
            $name = self::name($table['schema'], $table['name']);
            if ($table['kind'] === 'table') {
                // Here a table is always closed until a policy opens it
                $sql[] = "alter table {$name} enable row level security;";
            }
            $sql[] = "revoke all on {$name} from anon, authenticated;";
            $sql[] = "grant all on {$name} to service_role;";
            if ($closeKept && ! empty($table['materialized'])) {
                $sql[] = '-- It shows every row to everybody who may read it, and here it did not. Say who may: grant select on ... to ...';
                $this->closed[] = $key;

                continue;
            }
            foreach ($this->catalog->grants[$key] ?? [] as $role => $rights) {
                if ($rights !== []) {
                    $sql[] = 'grant '.implode(', ', $rights)." on {$name} to {$role};";
                }
            }
            foreach ($this->catalog->columnGrants[$key] ?? [] as $role => $rights) {
                foreach ($rights as $right => $columns) {
                    $sql[] = "grant {$right} (".self::list($columns).") on {$name} to {$role};";
                }
            }
            if ($table['comment'] !== null) {
                $sql[] = "comment on {$table['kind']} {$name} is ".self::text($table['comment']).';';
            }
            foreach ($table['columns'] as $column) {
                if (($column['comment'] ?? null) !== null) {
                    $sql[] = "comment on column {$name}.".self::id($column['name']).' is '.self::text($column['comment']).';';
                }
            }
        }
        foreach ($this->sorted($this->catalog->policies) as $key => $policies) {
            foreach ($in($key) ? $this->byName($policies) : [] as $policy) {
                $sql[] = self::policy($this->catalog->tables[$key], $policy);
            }
        }
        foreach ($this->sorted($this->catalog->triggers) as $key => $triggers) {
            foreach ($this->byName($numbered ? $triggers : $own($triggers)) as $trigger) {
                if ($in($key) || $in($trigger['function'][0] ?? 'public')) {
                    $sql[] = self::trigger(self::name(...explode('.', $key, 2)), $trigger);
                }
            }
        }

        return implode("\n\n", $sql)."\n";
    }

    /** @return list<array> */
    public function byName(array $items): array
    {
        usort($items, fn ($a, $b) => strcmp($a['name'], $b['name']));

        return $items;
    }

    public function sorted(array $items): array
    {
        ksort($items, SORT_STRING);

        return $items;
    }
}
