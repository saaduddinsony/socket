<?php

namespace Socket\Core\Schema;

use Socket\Core\Sql\Types;

/**
 * What the project's database holds, in Postgres's own terms: tables, columns, policies, grants,
 * functions and triggers. On MySQL this is the truth and the MySQL tables follow it. On Postgres
 * it is read from the database.
 *
 * Tables are keyed "schema.name".
 */
final class Catalog
{
    /** Schemas that belong to Socket. A script or a bundle never creates, replaces or drops them. */
    public const RESERVED = [
        'auth', 'storage', 'storage_catalog', 'storage_vectors', 'realtime', '_realtime', 'extensions', 'graphql',
        'graphql_public', 'vault', 'pgsodium', 'pgsodium_masks', 'pgboss_v12', 'pgbouncer', 'net', 'cron', 'pgmq', 'supabase_functions',
        'supabase_migrations', '_analytics', '_socket_metadata', 'ai', 'information_schema', 'pg_catalog', 'pg_toast', 'socket',
    ];

    public int $version = 0;

    /** @var list<string> */
    /** The last number given to a table */
    public int $oid = 0;

    public array $schemas = ['public'];

    /** @var array<string,string> schema => what somebody wrote about it */
    public array $comments = [];

    /** @var array<string,array> */
    public array $tables = [];

    /** @var array<string,list<string>> */
    public array $enums = [];

    /** @var array<string,string> domains and row types, on Postgres only, as the SQL that makes them */
    public array $types = [];

    /** @var array<string,list<array>> */
    public array $functions = [];

    /** @var array<string,list<array>> */
    public array $policies = [];

    /** @var array<string,array<string,list<string>>> table => role => privileges */
    public array $grants = [];

    /** @var array<string,array<string,array<string,list<string>>>> table => role => privilege => columns, where a role has it on single columns */
    public array $columnGrants = [];

    /** @var array<string,array{table?:array<string,list<string>>,function?:list<string>}> schema => what new things in it give away, where that was changed */
    public array $defaults = [];

    /** How many of Socket's own steps this project has run, see Setup */
    public int $step = 0;

    /** @var array<string,list<array>> */
    public array $triggers = [];

    /** @var array<string,array<string,string>> the fields of composite types */
    public array $composites = [];

    /** @var list<string> tables that announce their changes */
    public array $publication = [];

    /** @var array<string,array{schema:?string}> */
    public array $extensions = [];

    /** @var array<string,int> */
    public array $sequences = [];

    /** @var list<array{kind:string,name:string,sql:string,reason:string}> kept, exported again, and not running */
    public array $stored = [];

    /** @var array<string,list<string>> who of anon and authenticated may look into a schema, where a script said so */
    public array $usage = [];

    /** What Postgres::print() said when the catalog was read, to see whether it still holds */
    public string $print = '';

    private const PARTS = ['schemas', 'comments', 'tables', 'enums', 'types', 'composites', 'functions', 'policies', 'grants', 'columnGrants', 'defaults', 'triggers', 'publication', 'extensions', 'sequences', 'stored', 'usage', 'step', 'oid', 'print'];

    public static function fromArray(array $data, int $version = 0): self
    {
        $catalog = new self;
        $catalog->version = $version;
        foreach (self::PARTS as $part) {
            if (isset($data[$part])) {
                $catalog->{$part} = $data[$part];
            }
        }

        return $catalog;
    }

    public function toArray(): array
    {
        $data = [];
        foreach (self::PARTS as $part) {
            $data[$part] = $this->{$part};
        }

        return $data;
    }

    /** Extensions of a Supabase project whose work Socket does itself */
    public const STAND_INS = [
        'pg_cron' => 'Job scheduler for Postgres, done by Socket', 'pg_net' => 'Async HTTP requests, done by Socket', 'supabase_vault' => 'Secrets for functions and jobs, done by Socket',
        'pgmq' => 'Message queues, done by Socket', 'uuid-ossp' => 'Generate universally unique identifiers', 'moddatetime' => 'Functions for tracking the last change of a row',
    ];

    /** Whether a script stays out of a schema. The queues are Socket's, but an app sets their rights and policies itself. */
    public static function isClosed(string $schema): bool
    {
        return $schema !== 'pgmq' && self::isReserved($schema);
    }

    public static function isReserved(string $schema): bool
    {
        return in_array($schema, self::RESERVED, true) || str_starts_with($schema, 'pg_') || str_starts_with($schema, '_socket');
    }

    public function find(?string $schema, string $name): ?array
    {
        return $this->tables[($schema ?? 'public').'.'.$name] ?? null;
    }

    /** @return list<array> the relations of a schema */
    public function of(string $schema): array
    {
        return array_values(array_filter($this->tables, fn ($table) => $table['schema'] === $schema));
    }

    /** @return list<string> the schemas of the person's own, in name order */
    public function ownSchemas(): array
    {
        $own = array_values(array_filter($this->schemas, fn ($schema) => ! self::isReserved($schema)));
        sort($own);

        return $own;
    }

    /** The values an enum column accepts, or null for any other column */
    public function enumOf(string $type): ?array
    {
        $type = Types::element($type) ?? $type;

        return $this->enums[str_contains($type, '.') ? $type : "public.{$type}"] ?? null;
    }

    /** What a row of this type holds, written the way a table is: the type is a table's name or a composite type */
    public function rowOf(?string $type): ?array
    {
        if ($type === null) {
            return null;
        }
        [$schema, $name] = str_contains($type, '.') ? explode('.', $type, 2) : ['public', $type];
        $fields = $this->composites["{$schema}.{$name}"] ?? null;
        if ($fields === null) {
            return $this->find($schema, $name);
        }
        $columns = [];
        foreach ($fields as $field => $of) {
            $columns[$field] = ['name' => $field, 'type' => $of, 'nullable' => true, 'default' => null, 'identity' => null, 'generated' => null];
        }

        return ['name' => $name, 'schema' => $schema, 'columns' => $columns, 'pk' => [], 'fks' => [], 'unique' => []];
    }

    public static function kindOf(array $column): string
    {
        return Types::kind($column['type']);
    }

    /** Columns a caller may see: everything but the row number Socket adds to a table without a primary key */
    public static function visible(array $table): array
    {
        return $table['columns'];
    }

    /** The columns that name one row */
    public static function key(array $table): array
    {
        if ($table['pk'] !== []) {
            return $table['pk'];
        }
        if (! empty($table['rowid'])) {
            return [is_string($table['rowid']) ? $table['rowid'] : self::ROWID];
        }
        foreach ($table['columns'] as $column) {
            if ($column['identity'] !== null) {
                return [$column['name']];
            }
        }

        return [];
    }

    /** The hidden column that names a row where a table has no primary key */
    public const ROWID = '__socket_row';

    public function isGranted(string $table, string $role, string $privilege): bool
    {
        if ($role === 'service_role') {
            return true;
        }

        return in_array($privilege, $this->grants[$table][$role] ?? [], true);
    }

    /**
     * The columns a role may use, where it has the right on single columns only
     *
     * @return ?list<string> null when the right is on the whole table
     */
    public function grantedColumns(string $table, string $role, string $privilege): ?array
    {
        return $this->isGranted($table, $role, $privilege) ? null : ($this->columnGrants[$table][$role][$privilege] ?? []);
    }

    public const TABLE_RIGHTS = ['select', 'insert', 'update', 'delete'];

    /** @return array<string,list<string>> role => rights, for a new table */
    public function defaultRights(string $schema): array
    {
        return $this->defaults[$schema]['table'] ?? ['anon' => self::TABLE_RIGHTS, 'authenticated' => self::TABLE_RIGHTS];
    }

    /** @return list<string> the roles that may call a new function */
    public function defaultCallers(string $schema): array
    {
        return $this->defaults[$schema]['function'] ?? ['public', 'anon', 'authenticated'];
    }

    /** Policies on a table for an action, for the role that asks. @return list<array> */
    public function policiesFor(string $table, string $action, string $role): array
    {
        return array_values(array_filter(
            $this->policies[$table] ?? [],
            fn ($policy) => ($policy['action'] === 'all' || $policy['action'] === $action)
                && ($policy['roles'] === [] || in_array($role, $policy['roles'], true)),
        ));
    }

    /** @return list<string> the triggers that somebody wrote and that run when a row is made in this table, or in a part of it */
    public function onInsert(string $table): array
    {
        $names = [];
        foreach ($this->triggers as $key => $triggers) {
            if ($key === $table || ($this->tables[$key]['part'] ?? null) === $table) {
                array_push($names, ...array_column(array_filter($triggers, fn ($trigger) => $trigger['enabled'] && in_array('insert', $trigger['events'], true)), 'name'));
            }
        }
        $names = array_values(array_unique($names));
        sort($names);

        return $names;
    }

    /** @return list<array{fk:array,from:array}> foreign keys of other tables that point at this one */
    public function incoming(string $table): array
    {
        $found = [];
        foreach ($this->tables as $other) {
            foreach ($other['fks'] ?? [] as $key) {
                if ($key['ref'][0].'.'.$key['ref'][1] === $table) {
                    $found[] = ['fk' => $key, 'from' => $other];
                }
            }
        }

        return $found;
    }
}
