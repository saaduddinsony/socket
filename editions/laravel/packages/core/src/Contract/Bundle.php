<?php

namespace Socket\Core\Contract;

use Socket\Core\Db\Db;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Dump;
use Socket\Core\Sql\Types;
use Socket\Core\Support\Json;

/** The project bundle: a project written down as text files that every Socket edition reads. */
final class Bundle
{
    public const FORMAT = 1;

    public const SEED_ROWS = 5000;

    public const SEED_BYTES = 4 * 1024 * 1024;

    private Catalog $catalog;

    public function __construct(private Project $project)
    {
        $this->catalog = $project->catalog();
    }

    // ------------------------------------------------------------------ describing

    public function table(array $table): array
    {
        $columns = [];
        foreach ($table['columns'] as $column) {
            $type = Types::neutral($column['type'], $this->catalog->enumOf($column['type']) !== null);
            $columns[] = [
                'name' => $column['name'], 'native_type' => $column['type'], 'nullable' => $column['nullable'],
                'default' => $column['generated'] ?? $column['default'], 'identity' => $column['identity'], 'generated' => $column['generated'] !== null,
                'type' => $type, 'portable' => $type !== 'other',
            ];
        }

        return [
            'schema' => $table['schema'], 'name' => $table['name'], 'columns' => $columns, 'primary_key' => $table['pk'],
            'foreign_keys' => array_map(fn ($key) => ['name' => $key['name'], 'columns' => $key['columns'], 'references' => ['schema' => $key['ref'][0], 'table' => $key['ref'][1], 'columns' => $key['refcols']], 'on_delete' => $key['delete'], 'on_update' => $key['update']], $this->byName($table['fks'])),
            'unique' => array_map(fn ($key) => ['name' => $key['name'], 'columns' => $key['columns']], $this->byName($table['unique'])),
            'checks' => array_map(fn ($check) => ['name' => $check['name'], 'expression' => Dump::check($check)], $this->byName($table['checks'])),
            'indexes' => array_map(fn ($index) => ['name' => $index['name'], 'definition' => Dump::index($table, $index)], $this->byName($table['indexes'])),
            'row_security' => true,
            // Its rows are those of the whole table too, so whoever copies rows leaves it out
        ] + (isset($table['part']) ? ['part_of' => $table['part']] : []);
    }

    private function byName(array $items): array
    {
        usort($items, fn ($a, $b) => strcmp($a['name'], $b['name']));

        return $items;
    }

    private static function strip(string $text): string
    {
        $text = trim($text);
        while (str_starts_with($text, '(') && str_ends_with($text, ')')) {
            $depth = 0;
            for ($i = 0; $i < strlen($text) - 1; $i++) {
                $depth += $text[$i] === '(' ? 1 : ($text[$i] === ')' ? -1 : 0);
                if ($depth === 0) {
                    return $text;
                }
            }
            $text = trim(substr($text, 1, -1));
        }

        return $text;
    }

    private static function rows(?string $expression): string|array|null
    {
        if ($expression === null) {
            return null;
        }
        $text = self::strip($expression);
        $caller = '(?:\(\s*select\s+)?auth\.uid\(\)(?:\s+as\s+uid)?\s*\)?';
        $column = '"?([a-z_][a-z0-9_]*)"?';
        if (preg_match('/^true$/i', $text)) {
            return 'all';
        }
        if (preg_match('/^false$/i', $text)) {
            return 'none';
        }
        if (preg_match("/^{$column}\s*=\s*{$caller}$/i", $text, $m) || preg_match("/^{$caller}\s*=\s*{$column}$/i", $text, $m)) {
            return ['own' => $m[1]];
        }

        return null;
    }

    /** The policy in plain words, or null when it needs SQL to say */
    public static function rule(array $policy): ?array
    {
        if (! $policy['permissive']) {
            return null;
        }
        $using = self::rows($policy['using']);
        $check = self::rows($policy['check']);
        if (($policy['using'] !== null && $using === null) || ($policy['check'] !== null && $check === null)) {
            return null;
        }
        $who = $policy['roles'];
        sort($who);
        $who = $who === [] ? ['public'] : $who;
        if ($policy['action'] === 'insert') {
            return $check === null ? null : ['who' => $who, 'action' => 'insert', 'rows' => $check];
        }
        if ($using === null) {
            return null;
        }
        $accepts = $check ?? $using;

        return ['who' => $who, 'action' => $policy['action'], 'rows' => $using] + (in_array($policy['action'], ['update', 'all'], true) && $accepts !== $using ? ['accepts' => $accepts] : []);
    }

    public function policy(string $key, array $policy): array
    {
        [$schema, $table] = explode('.', $key, 2);
        $rule = self::rule($policy);

        return ['schema' => $schema, 'table' => $table, 'name' => $policy['name'], 'action' => $policy['action'], 'roles' => $policy['roles'], 'permissive' => $policy['permissive'],
            'using' => $policy['using'], 'check' => $policy['check'], 'rule' => $rule, 'postgres_only' => $rule === null];
    }

    // ------------------------------------------------------------------ export

    /** @param ?list<string> $only */
    public function export(bool $seed, ?array $only, array $authSettings): array
    {
        $schemas = $this->catalog->ownSchemas();
        sort($schemas);
        $whole = $only === null;
        if (! $whole) {
            $schemas = array_values(array_intersect($schemas, $only));
        }
        $dump = new Dump($this->catalog);
        $in = fn (string $key) => in_array(explode('.', $key, 2)[0], $schemas, true);
        $tables = array_values(array_filter($dump->sorted($this->catalog->tables), fn ($table) => $table['kind'] === 'table' && in_array($table['schema'], $schemas, true)));
        $enums = [];
        foreach ($dump->sorted($this->catalog->enums) as $key => $values) {
            if ($in($key)) {
                [$schema, $name] = explode('.', $key, 2);
                $enums[] = ['schema' => $schema, 'name' => $name, 'values' => $values];
            }
        }
        $policies = [];
        foreach ($dump->sorted($this->catalog->policies) as $key => $list) {
            if ($in($key) || ($whole && $key === 'storage.objects')) {
                foreach ($dump->byName($list) as $policy) {
                    $policies[] = $this->policy($key, $policy);
                }
            }
        }
        $functions = $triggers = $views = $mayHoldKeys = [];
        foreach ($dump->sorted($this->catalog->functions) as $key => $overloads) {
            foreach ($in($key) ? $overloads : [] as $function) {
                $functions[] = ['schema' => $function['schema'], 'name' => $function['name'], 'arguments' => Dump::arguments($function), 'language' => $function['language']];
            }
        }
        foreach ($dump->sorted($this->catalog->triggers) as $key => $list) {
            [$schema, $table] = explode('.', $key, 2);
            foreach ($in($key) ? $dump->byName($list) : [] as $trigger) {
                $triggers[] = ['schema' => $schema, 'table' => $table, 'name' => $trigger['name']];
                if ($trigger['function'] === ['supabase_functions', 'http_request'] && ($held = self::mayHoldKey($trigger['args'])) !== null) {
                    $mayHoldKeys[] = ['schema' => $schema, 'table' => $table, 'trigger' => $trigger['name']] + $held;
                }
            }
        }
        foreach ($dump->sorted($this->catalog->tables) as $key => $table) {
            if ($table['kind'] === 'view' && $in($key)) {
                $views[] = ['schema' => $table['schema'], 'name' => $table['name'], 'materialized' => ! empty($table['materialized'])];
            }
        }
        $described = array_map($this->table(...), $tables);
        $odd = [];
        foreach ($described as $table) {
            foreach ($table['columns'] as $column) {
                if (! $column['portable']) {
                    $odd[] = ['schema' => $table['schema'], 'table' => $table['name'], 'column' => $column['name'], 'native_type' => $column['native_type']];
                }
            }
        }
        $buckets = ! $whole ? [] : array_map(fn ($bucket) => [
            'id' => $bucket['id'], 'name' => $bucket['name'], 'public' => (bool) $bucket['public'], 'file_size_limit' => $bucket['file_size_limit'] === null ? null : (int) $bucket['file_size_limit'],
            'allowed_mime_types' => self::listOf($bucket['allowed_mime_types']),
        ], $this->project->db->all($this->project->sql('select id, name, public, file_size_limit, allowed_mime_types from {storage.buckets} order by id')));
        $realtime = array_values(array_filter($this->catalog->publication, $in));
        sort($realtime);
        $json = fn (mixed $value) => json_encode($value, JSON_PRETTY_PRINT | Json::FLAGS)."\n";
        $extensions = array_map(fn ($name, $item) => ['name' => $name, 'schema' => $item['schema'] ?? 'extensions'], array_keys($this->catalog->extensions), $this->catalog->extensions);
        $files = [
            'schema/tables.json' => $json(['schemas' => $schemas, 'enums' => $enums, 'tables' => $described]),
            'schema/postgres.sql' => $dump->sql($schemas, closeKept: $this->project->db->mysql).$this->laterRights($schemas),
            'schema/postgres-only.json' => $json(['extensions' => $extensions, 'functions' => $functions, 'triggers' => $triggers, 'views' => $views, 'columns' => $odd,
                'policies' => array_map(fn ($policy) => array_intersect_key($policy, array_flip(['schema', 'table', 'name'])), array_values(array_filter($policies, fn ($policy) => $policy['postgres_only'])))]),
            'policies/policies.json' => $json($policies), 'storage/buckets.json' => $json($buckets),
            'realtime/tables.json' => $json(array_map(fn ($key) => array_combine(['schema', 'table'], explode('.', $key, 2)), $realtime)),
            'auth/settings.json' => $json((object) $authSettings),
        ];
        // They belong to the project as a whole, like the buckets and the functions
        $whole && $files['auth/config.json'] = $json((object) (new SignInFile($this->project))->export());
        // Like the buckets, they belong to the project as a whole
        $server = $whole ? (new FunctionFiles($this->project))->export() : ['list' => [], 'files' => [], 'secrets' => [], 'left_out' => []];
        $files += ['functions/functions.json' => $json($server['list']), 'functions/secrets.json' => $json($server['secrets'])] + $server['files'];
        $skipped = [];
        if ($seed) {
            $size = 0;
            $rows = new Rows($this->project);
            foreach (array_filter($tables, fn ($table) => ! isset($table['part'])) as $table) {
                $found = $rows->some($table, self::SEED_ROWS + 1);
                if ($found === []) {
                    continue;
                }
                $text = implode("\n", $found)."\n";
                if (count($found) > self::SEED_ROWS || $size + strlen($text) > self::SEED_BYTES) {
                    $skipped[] = "{$table['schema']}.{$table['name']}";

                    continue;
                }
                $size += strlen($text);
                $files["seed/{$table['schema']}.{$table['name']}.ndjson"] = $text;
            }
        }
        $value = fn (mixed $item) => json_encode($item, Json::FLAGS);
        $files['socket.toml'] = implode("\n", [
            '# A Socket project bundle. Socket puts no key, password or secret of its own in it.', 'format = '.self::FORMAT, '',
            '[project]', "name = {$value($this->project->config['name'])}", "ref = {$value($this->project->ref())}", '',
            // Whatever the database is, a bundle's SQL is Postgres's, so a Postgres install can run all of it
            '[source]', 'edition = "php"', "version = {$value(Api::VERSION)}", 'engine = "postgres"', "engine_version = {$value($this->project->db->mysql ? '15' : $this->project->db->version)}", "database = {$value(self::database($this->project->db))}", 'exported_at = '.$value(gmdate('Y-m-d\TH:i:s.000\Z')), '',
            '[contents]', "schemas = {$value($schemas)}", 'tables = '.count($tables), 'policies = '.count($policies), 'functions = '.count($functions), 'buckets = '.count($buckets),
            'server_functions = '.count($server['list']), "server_functions_left_out = {$value($server['left_out'])}",
            // On MySQL and MariaDB such a view asks for the rights of its reader. On Postgres it shows all of it.
            "closed_materialized_views = {$value($dump->closed)}",
            'seed = '.($seed ? 'true' : 'false'), "seed_skipped = {$value($skipped)}",
            'webhooks_that_may_hold_keys = '.$value(array_map(fn ($one) => "{$one['schema']}.{$one['table']}.{$one['trigger']}", $mayHoldKeys)), '',
        ]);

        return ['format' => self::FORMAT, 'files' => $files, 'may_hold_keys' => $mayHoldKeys];
    }

    /**
     * A webhook's address and headers stand in the schema, so they leave with it. Whoever exports a
     * project is told where to look for a key: by name, and never what a header or an address holds.
     *
     * @param  list<string>  $args  address, method, headers, parameters, timeout
     * @return ?array{headers:list<string>,address:bool}
     */
    private static function mayHoldKey(array $args): ?array
    {
        $names = function (?string $json) {
            $value = json_decode($json === null || $json === '' ? '{}' : $json, true);

            return is_array($value) ? array_map(strval(...), array_keys($value)) : ['?'];
        };
        $headers = array_values(array_filter($names($args[2] ?? null), fn ($name) => strtolower($name) !== 'content-type'));
        $address = strpbrk($args[0] ?? '', '?@') !== false || $names($args[3] ?? null) !== [];

        return $headers === [] && ! $address ? null : ['headers' => $headers, 'address' => $address];
    }

    public static function database(Db $db): string
    {
        return $db->mysql ? ($db->maria ? 'mariadb' : 'mysql') : 'postgres';
    }

    private static function listOf(mixed $value): ?array
    {
        if ($value === null) {
            return null;
        }

        return str_starts_with((string) $value, '{') ? \Socket\Core\Schema\Values::parseArray($value) : Json::arrays($value);
    }

    // ------------------------------------------------------------------ import

    private static function refuse(string $message): Fail
    {
        return new Fail(400, 'bad_bundle', $message);
    }

    /** @return array<string,array<string,mixed>> */
    private static function manifest(string $text): array
    {
        $result = ['' => []];
        $section = '';
        foreach (explode("\n", $text) as $index => $line) {
            $line = trim($line);
            if ($line === '' || $line[0] === '#') {
                continue;
            }
            if (preg_match('/^\[([A-Za-z0-9_.-]+)\]$/', $line, $m)) {
                $section = $m[1];
                $result[$section] ??= [];
            } elseif (preg_match('/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/', $line, $m)) {
                $result[$section][$m[1]] = json_decode($m[2], true);
                if (json_last_error() !== JSON_ERROR_NONE) {
                    throw self::refuse('socket.toml, line '.($index + 1).": cannot read the value of {$m[1]}");
                }
            } else {
                throw self::refuse('socket.toml, line '.($index + 1).": cannot read \"{$line}\"");
            }
        }

        return $result;
    }

    /** @param ?\Closure $settings called after the sign-in settings changed. Without it they only get named. */
    public function import(mixed $envelope, string $mode, bool $dry, ?\Closure $settings = null): array
    {
        $files = is_array($envelope) ? ($envelope['files'] ?? null) : null;
        if (! is_array($files) || array_is_list($files)) {
            throw self::refuse('A bundle is sent as { "format": 1, "files": { "<path>": "<text>" } }');
        }
        foreach ($files as $path => $text) {
            if (! preg_match('#^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_. -]*)*$#', (string) $path) || str_contains((string) $path, '..')) {
                throw self::refuse("Not a valid path in a bundle: {$path}");
            }
            if (! is_string($text)) {
                throw self::refuse("{$path} is not text");
            }
        }
        $manifest = self::manifest($files['socket.toml'] ?? throw self::refuse('The bundle has no socket.toml'));
        $format = $manifest['']['format'] ?? null;
        if (! is_int($format) || $format < 1) {
            throw self::refuse('socket.toml does not say which bundle format this is');
        }
        if ($format > self::FORMAT) {
            throw self::refuse("This bundle is format {$format}, and this install reads up to format ".self::FORMAT.'. Update Socket to import it.');
        }
        $read = function (string $path, array $fallback) use ($files): array {
            $value = isset($files[$path]) ? json_decode($files[$path], true) : $fallback;

            return is_array($value) ? $value : throw self::refuse("{$path} is not valid JSON");
        };
        $schema = $read('schema/tables.json', ['schemas' => [], 'tables' => []]);
        if (! is_array($schema['schemas'] ?? null) || ! is_array($schema['tables'] ?? null)) {
            throw self::refuse('schema/tables.json must have "schemas" and "tables"');
        }
        $schemas = $schema['schemas'];
        foreach ($schemas as $name) {
            if (! is_string($name) || ! preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $name)) {
                throw self::refuse('Not a valid schema name: '.(is_string($name) ? $name : '?'));
            }
            if (Catalog::isReserved($name)) {
                throw self::refuse("The schema \"{$name}\" belongs to Socket and cannot come from a bundle");
            }
        }
        foreach ($schema['tables'] as $table) {
            if (! in_array($table['schema'] ?? null, $schemas, true)) {
                throw self::refuse('Table '.($table['schema'] ?? '?').'.'.($table['name'] ?? '?').' is in a schema that schema/tables.json does not list');
            }
        }
        $policies = $read('policies/policies.json', []);
        $buckets = $read('storage/buckets.json', []);
        $sql = [];
        if ($mode === 'replace') {
            $this->keepOthers($schemas);
            array_push($sql, ...array_map($this->again(...), $schemas));
        }
        $fromPostgres = ($manifest['source']['engine'] ?? 'postgres') === 'postgres';
        $fromPostgres && array_push($sql, ...$this->extensions($read('schema/postgres-only.json', [])['extensions'] ?? [], $schemas));
        $whole = $fromPostgres && isset($files['schema/postgres.sql']);
        if (! $whole) {
            // Rows in parts stand in the whole table, and how it was split can't be said here
            $schema['tables'] = array_values(array_filter($schema['tables'], fn ($table) => ! isset($table['part_of'])));
        }
        // This edition writes down who may use each thing. Postgres only writes what it changes from nothing.
        $silent = $whole && ($manifest['source']['edition'] ?? null) !== 'php';
        $silent && array_push($sql, ...array_map($this->closed(...), $schemas));
        $dump = $whole ? self::dump($files['schema/postgres.sql']) : '';
        $sql[] = $whole ? $dump : $this->tablesSql($schema, $fromPostgres)."\n".$this->grantsSql($schema, $policies);
        $whole && array_push($sql, ...$this->shut($dump, $mode === 'replace' ? $schemas : array_diff($schemas, $this->catalog->schemas)));
        foreach ($policies as $policy) {
            $inside = in_array($policy['schema'] ?? '', $schemas, true);
            if ($inside && $whole) {
                continue;
            }
            if (! $inside && ! (($policy['schema'] ?? '') === 'storage' && ($policy['table'] ?? '') === 'objects')) {
                throw self::refuse('Policy '.($policy['name'] ?? '?').' is on '.($policy['schema'] ?? '?').'.'.($policy['table'] ?? '?').', which a bundle cannot change');
            }
            $sql[] = self::policySql($policy);
        }
        // In "create", a schema that was here keeps its own rights for what is made later, and a new one takes
        // those of the dump. "replace" takes the dump's, unless it says nothing about them.
        $says = $whole && preg_match('/^alter default privileges\b/im', $files['schema/postgres.sql']) === 1;
        if ($mode === 'create' ? $silent || $says : ! $silent && ! $says) {
            foreach (array_intersect($schemas, $this->catalog->schemas) as $name) {
                if ($mode === 'create' || isset($this->catalog->defaults[$name])) {
                    $sql[] = $this->laterRight($name);
                }
            }
        }
        $publish = array_values(array_filter($read('realtime/tables.json', []), fn ($entry) => in_array($entry['schema'] ?? '', $schemas, true)));
        $seeds = [];
        ksort($files, SORT_STRING);
        foreach ($files as $path => $text) {
            if (! str_starts_with($path, 'seed/') || ! str_ends_with($path, '.ndjson')) {
                continue;
            }
            $table = current(array_filter($schema['tables'], fn ($table) => "seed/{$table['schema']}.{$table['name']}.ndjson" === $path)) ?: throw self::refuse("{$path} has rows for a table that schema/tables.json does not list");
            $seeds["{$table['schema']}.{$table['name']}"] = $text;
        }
        $carried = new FunctionFiles($this->project);
        $server = $carried->read($files, $read('functions/functions.json', []), $read('functions/secrets.json', []), $mode);
        $signIn = new SignInFile($this->project);
        $wanted = $read('auth/config.json', []);
        $auth = $signIn->read($wanted, $mode, function (string $name) use ($files, $schemas) {
            [$schema, $own] = explode('.', $name, 2);
            $parts = array_map(fn ($part) => '"?'.preg_quote($part, '/').'"?', [$schema, $own]);

            return in_array($schema, $schemas, true) ? preg_match("/function\\s+{$parts[0]}\\s*\\.\\s*{$parts[1]}\\s*\\(/i", $files['schema/postgres.sql'] ?? '') === 1 : isset($this->catalog->functions[$name]);
        });
        $rows = new Rows($this->project);
        $rows->import(implode("\n\n", $sql), $dry, $publish, $seeds, function () use ($buckets, $carried, $server) {
            $this->saveBuckets($buckets);
            $carried->save($server['write']);
        });
        if (! $dry) {
            // Now it shows which functions are there and run
            $functions = $this->project->catalog()->functions;
            $auth = $signIn->read($wanted, $mode, fn (string $name) => isset($functions[$name]));
            try {
                if ($settings !== null && $auth['write'] !== []) {
                    $signIn->save($auth['write']);
                    $settings();
                }
            } catch (\Throwable) {
                // The rest of the folder is in by now, so this does not hide it
                $why = 'The settings could not be saved. Send the folder again, or enter it in the dashboard.';
                array_push($auth['answer']['left_out'], ...array_map(fn ($name) => ['name' => $name, 'why' => $why], $auth['answer']['changed']));
                $auth['answer']['changed'] = [];
            }
        }

        $auth['answer'] += ['waiting' => []];
        if ($settings === null) {
            [$auth['answer']['waiting'], $auth['answer']['changed']] = [$auth['answer']['changed'], []];
        }

        return [
            'imported' => ! $dry, 'dry_run' => $dry, 'mode' => $mode,
            'summary' => ['schemas' => $schemas, 'tables' => count($schema['tables']), 'policies' => count($policies), 'buckets' => count($buckets), 'seeded_tables' => array_keys($seeds),
                'functions' => count($server['answer']['written']) + count($server['answer']['unchanged'])],
            'functions' => $server['answer'],
            'auth' => $auth['answer'],
            // Every table of this edition is closed until a policy opens it, also one that was open where it comes from
            'closed_tables' => array_values(array_map(fn ($table) => "{$table['schema']}.{$table['name']}", array_filter($schema['tables'], fn ($table) => ($table['row_security'] ?? true) === false))),
            // And a view shows no more than its reader may see in the tables, also one that showed everything where it comes from
            'closed_views' => $whole ? $this->closedViews($dump, $manifest['contents']['closed_materialized_views'] ?? []) : [],
        ];
    }

    /** A column whose type lies in a schema that is made again would be lost with it, in tables that the bundle does not bring back */
    private function keepOthers(array $schemas): void
    {
        $found = [];
        foreach ($this->catalog->tables as $key => $table) {
            if (($table['kind'] ?? 'table') === 'view' || in_array($table['schema'], $schemas, true) || Catalog::isReserved($table['schema'])) {
                continue;
            }
            foreach ($table['columns'] as $column) {
                $type = str_replace('"', '', rtrim((string) $column['type'], '[]'));
                $type = str_contains($type, '.') ? $type : "public.{$type}";
                if (in_array(strstr($type, '.', true), $schemas, true) && array_intersect_key([$type => 1], $this->catalog->enums + $this->catalog->types + $this->catalog->composites) !== []) {
                    $found[] = "{$key}.{$column['name']}";
                }
            }
        }
        if ($found !== []) {
            throw new Fail(422, 'in_use', 'These columns in other schemas use types of a schema that would be made again, and would be lost: '.implode(', ', $found));
        }
    }

    /**
     * Empties a schema. On Postgres an extension can live in it, and would go with it, together with
     * every column of its types in the whole database. Then only the project's own things go.
     */
    private function again(string $schema): string
    {
        $name = Db::quote($schema);
        $lives = array_filter($this->catalog->extensions, fn ($item) => ($item['schema'] ?? null) === $schema && empty($item['stands_in']));
        if ($this->project->db->mysql || $lives === []) {
            return "drop schema if exists {$name} cascade;\ncreate schema if not exists {$name};";
        }
        $text = Dump::text($schema);
        $own = fn (string $kind, string $oid) => "not exists (select 1 from pg_depend d where d.classid = 'pg_catalog.{$kind}'::regclass and d.objid = {$oid} and d.deptype = 'e')";

        return "do \$replace\$
declare item record;
begin
  for item in
    select 1 as step, case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' when 'f' then 'foreign table' else 'table' end as kind, format('%I.%I', {$text}, c.relname) as name
    from pg_catalog.pg_class c where c.relnamespace = {$text}::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and {$own('pg_class', 'c.oid')}
      -- The sequence of an identity column goes with its table, and cannot go alone
      and not exists (select 1 from pg_depend d where d.classid = 'pg_catalog.pg_class'::regclass and d.objid = c.oid and d.deptype = 'i' and c.relkind = 'S')
    union all
    select 2, 'routine', format('%I.%I(%s)', {$text}, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    from pg_catalog.pg_proc p where p.pronamespace = {$text}::regnamespace and {$own('pg_proc', 'p.oid')}
    union all
    select 3, 'type', format('%I.%I', {$text}, t.typname)
    from pg_catalog.pg_type t left join pg_catalog.pg_class c on c.oid = t.typrelid
    where t.typnamespace = {$text}::regnamespace and (t.typtype in ('e', 'd', 'r') or c.relkind = 'c') and {$own('pg_type', 't.oid')}
    order by 1, 2, 3
  loop
    execute format('drop %s if exists %s cascade', item.kind, item.name);
  end loop;
end \$replace\$;";
    }

    /** The extensions of a bundle that this host lets its database user make. Without the others, what needs them says so itself. @return list<string> */
    private function extensions(array $wanted, array $schemas): array
    {
        if ($this->project->db->mysql) {
            return [];
        }
        $sql = [];
        foreach ($wanted as $one) {
            [$name, $schema] = [$one['name'] ?? null, $one['schema'] ?? null];
            if (! is_string($name) || ! is_string($schema) || isset($this->catalog->extensions[$name]) || isset(Catalog::STAND_INS[$name]) || ! ($schema === 'extensions' || in_array($schema, $schemas, true))) {
                continue;
            }
            $may = $this->project->db->value("select 1 from pg_catalog.pg_available_extension_versions v join pg_catalog.pg_available_extensions a on a.name = v.name and a.default_version = v.version
                where v.name = ? and (not v.superuser or v.trusted or (select rolsuper from pg_catalog.pg_roles where rolname = current_user)) and has_database_privilege(current_database(), 'create')", [$name]);
            if ($may) {
                $sql[] = 'create schema if not exists '.Db::quote($schema).';';
                $sql[] = 'create extension if not exists '.Db::quote($name).' with schema '.Db::quote($schema).';';
            }
        }

        return $sql;
    }

    /** The few lines of a Postgres dump that stop it from coming into a database that is in use */
    private static function dump(string $sql): string
    {
        // "row_security = off" makes Postgres refuse to look at Socket's own tables, which the owner of a shared database may not pass
        $line = '^(?:(?<schema>CREATE SCHEMA (?!IF NOT EXISTS )(?<name>[^ ;]+);)|SET (?:transaction_timeout|row_security) = [^;\n]+;|SELECT pg_catalog\.set_config\(\'search_path\', \'\', false\);|\\\\(?:un)?restrict [A-Za-z0-9]+|ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin [^\n]*;)(?=\r?$)';
        // What stands in quotes, such as the body of a function, is somebody's text and stays as it is
        $quoted = '(?<![\w$])\$(?<tag>(?:[A-Za-z_\x80-\xff][\w\x80-\xff]*)?)\$.*?\$\k<tag>\$|(?<!\w)[Ee]\'(?:[^\'\\\\]|\\\\.)*+\'|\'[^\']*+\'|"[^"]*+"|--[^\n]*+|\/\*.*?\*\/';
        $done = preg_replace_callback("/{$line}|{$quoted}/ms", fn (array $found) => match (true) {
            ($found['schema'] ?? '') !== '' => "CREATE SCHEMA IF NOT EXISTS {$found['name']};",
            preg_match('/^(?:SET |SELECT |\\\\|ALTER )/', $found[0]) === 1 => '',
            default => $found[0],
        }, $sql);

        return $done ?? throw self::refuse('schema/postgres.sql could not be read: '.preg_last_error_msg());
    }

    /**
     * Who may not look into a new schema: whoever the file doesn't name. Here only policies and rights on tables
     * count, but the next install that the project goes to asks for this too.
     *
     * @return list<string>
     */
    private function shut(string $sql, array $schemas): array
    {
        $open = [];
        foreach (\Socket\Core\Sql\Lexer::statements($sql) as $statement) {
            if (preg_match('/^grant\s+(?:usage|all|create\s*,\s*usage|usage\s*,\s*create)(?:\s+privileges)?\s+on\s+schema\s+(.+?)\s+to\s+(.+)$/is', $statement, $m) === 1) {
                $named = fn (string $list) => array_map(fn ($one) => trim($one, " \"\n\r\t;"), explode(',', $list));
                foreach ($named($m[1]) as $schema) {
                    $open[$schema] = [...$open[$schema] ?? [], ...$named(strtolower($m[2]))];
                }
            }
        }
        $sql = [];
        foreach ($schemas as $schema) {
            $left = in_array('public', $open[$schema] ?? [], true) ? [] : array_diff(['anon', 'authenticated'], $open[$schema] ?? []);
            $schema === 'public' || $left === [] || $sql[] = 'revoke usage on schema '.Db::quote($schema).' from '.implode(', ', $left).';';
        }

        return $sql;
    }

    /** Views that show their reader less here than where they come from. @return list<string> */
    private function closedViews(string $sql, mixed $closed): array
    {
        $found = is_array($closed) ? array_values(array_filter($closed, fn ($name) => is_string($name))) : [];
        foreach (\Socket\Core\Sql\Lexer::statements($sql) as $statement) {
            if (preg_match('/^create\s+(?:or\s+replace\s+)?(materialized\s+)?view\s+((?:"(?:[^"]|"")+"|[\w$]+)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[\w$]+))?)\s*(?:with\s*\(([^)]*)\))?/i', $statement, $m) !== 1) {
                continue;
            }
            $asks = preg_match("/\\bsecurity_invoker\\b(?:\\s*=\\s*'?(\\w+)'?)?/i", $m[3] ?? '', $said) === 1 && ! in_array(strtolower($said[1] ?? 'true'), ['false', 'off', 'no', '0', 'f', 'n'], true);
            if ($m[1] !== '' ? $this->project->db->mysql : ! $asks) {
                $found[] = str_replace('"', '', $m[2]);
            } elseif (array_filter($found, fn ($name) => preg_match('/(?<![\w$])'.preg_quote(substr($name, (int) strpos(".{$name}", '.')), '/').'(?![\w$])/', substr($statement, strlen($m[0]))) === 1) !== []) {
                // It stands on one of them
                $found[] = str_replace('"', '', $m[2]);
            }
        }

        return array_values(array_unique($found));
    }

    /** What is made in a schema is open to the API's roles at first. What was closed where a dump comes from has to stay closed. */
    private function closed(string $schema): string
    {
        $in = 'alter default privileges in schema '.Db::quote($schema);

        return 'create schema if not exists '.Db::quote($schema).";\n{$in} revoke all on tables from anon, authenticated;\n{$in} revoke execute on functions from anon, authenticated;";
    }

    /** Says who may use what is made later, when somebody changed that in one of the schemas */
    private function laterRights(array $schemas): string
    {
        return array_intersect_key($this->catalog->defaults, array_flip($schemas)) === [] ? '' : implode("\n", array_map($this->laterRight(...), $schemas))."\n";
    }

    private function laterRight(string $schema): string
    {
        $in = 'alter default privileges in schema '.Db::quote($schema);
        $tables = $this->catalog->defaultRights($schema);
        $callers = $this->catalog->defaultCallers($schema);
        $sql = ["{$in} revoke all on tables from anon, authenticated;", "{$in} revoke execute on functions from public, anon, authenticated;"];
        foreach ($tables as $role => $rights) {
            $rights === [] || $sql[] = "{$in} grant ".implode(', ', $rights)." on tables to {$role};";
        }
        $callers === [] || $sql[] = "{$in} grant execute on functions to ".implode(', ', $callers).';';

        return implode("\n", $sql);
    }

    private function saveBuckets(array $buckets): void
    {
        $own = new \Socket\Core\Data\Own($this->project);
        foreach ($buckets as $bucket) {
            $id = $bucket['id'] ?? null;
            if (! is_string($id) || $id === '') {
                throw self::refuse('A bucket has no id');
            }
            $types = is_array($bucket['allowed_mime_types'] ?? null) ? array_values(array_filter($bucket['allowed_mime_types'], fn ($one) => is_string($one))) : null;
            $set = ['public' => ($bucket['public'] ?? false) === true, 'file_size_limit' => is_int($bucket['file_size_limit'] ?? null) ? $bucket['file_size_limit'] : null,
                'allowed_mime_types' => $types === null ? null : ($this->project->db->mysql ? Json::encode($types) : \Socket\Core\Schema\Values::arrayText($types))];
            if ($own->update('storage.buckets', ['id' => $id], $set) === 0) {
                $own->insert('storage.buckets', ['id' => $id, 'name' => is_string($bucket['name'] ?? null) ? $bucket['name'] : $id] + $set);
            }
        }
    }

    private static function expression(string|array $rows): string
    {
        return is_string($rows) ? ($rows === 'all' ? 'true' : 'false') : '('.Db::quote((string) ($rows['own'] ?? '')).' = auth.uid())';
    }

    private static function policySql(array $policy): string
    {
        $rule = $policy['rule'] ?? null;
        $written = ($policy['using'] ?? null) !== null || ($policy['check'] ?? null) !== null;
        $label = "Policy {$policy['name']}";
        if (! $written && ! is_array($rule)) {
            throw self::refuse("{$label} on {$policy['schema']}.{$policy['table']} has neither a rule nor a condition");
        }
        $action = strtolower((string) ($written ? $policy['action'] : $rule['action']));
        if (! in_array($action, ['select', 'insert', 'update', 'delete', 'all'], true)) {
            throw self::refuse("{$label} has an unknown action: {$action}");
        }
        if ($written) {
            [$using, $check] = [$policy['using'] ?? null, $policy['check'] ?? null];
        } elseif ($action === 'insert') {
            [$using, $check] = [null, self::expression($rule['rows'])];
        } else {
            $using = self::expression($rule['rows']);
            $check = in_array($action, ['update', 'all'], true) ? self::expression($rule['accepts'] ?? $rule['rows']) : null;
        }
        $roles = array_values(array_filter($written ? ($policy['roles'] ?? []) : ($rule['who'] ?? [])));
        foreach ($roles as $role) {
            if (! preg_match('/^[a-z_][a-z0-9_]*$/i', $role)) {
                throw self::refuse("{$label} names an invalid role: {$role}");
            }
        }
        $table = ['schema' => $policy['schema'], 'name' => $policy['table']];

        return 'drop policy if exists '.Db::quote($policy['name']).' on '.Dump::name($policy['schema'], $policy['table']).";\n"
            .Dump::policy($table, ['name' => $policy['name'], 'action' => $action, 'roles' => in_array('public', $roles, true) ? [] : $roles, 'permissive' => ($policy['permissive'] ?? true) !== false, 'using' => $using, 'check' => $check]);
    }

    private function tablesSql(array $schema, bool $fromPostgres): string
    {
        $sql = [];
        $id = Db::quote(...);
        $list = fn (array $names) => implode(', ', array_map($id, $names));
        foreach ($schema['schemas'] as $name) {
            $sql[] = "create schema if not exists {$id($name)};";
        }
        foreach ($schema['enums'] ?? [] as $type) {
            $sql[] = "create type {$id($type['schema'])}.{$id($type['name'])} as enum (".implode(', ', array_map(Dump::text(...), $type['values'])).');';
        }
        $after = [];
        foreach ($schema['tables'] as $table) {
            $lines = [];
            foreach ($table['columns'] as $column) {
                $native = (string) ($column['native_type'] ?? '');
                $exact = ($fromPostgres && $native !== '') || in_array($column['type'], ['enum', 'other'], true);
                if ($exact && ! preg_match('/^[A-Za-z_"][A-Za-z0-9_ ".]*(\(\d+(,\d+)?\))?[a-z ]*(\[\])*$/', $native)) {
                    throw self::refuse("Column {$column['name']} has a type this database cannot create");
                }
                $line = $id($column['name']).' '.($exact ? $native : Types::fromNeutral($column['type']));
                if (! empty($column['generated']) && $column['default'] !== null) {
                    $line .= " generated always as ({$column['default']}) stored";
                } elseif ($column['identity'] ?? null) {
                    $line .= ' generated '.($column['identity'] === 'always' ? 'always' : 'by default').' as identity';
                } elseif (($column['default'] ?? null) !== null && $fromPostgres) {
                    $line .= " default {$column['default']}";
                }
                $lines[] = $line.($column['nullable'] ? '' : ' not null');
            }
            if ($table['primary_key'] !== []) {
                $lines[] = "primary key ({$list($table['primary_key'])})";
            }
            foreach ($table['unique'] ?? [] as $unique) {
                $lines[] = "constraint {$id($unique['name'])} unique ({$list($unique['columns'])})";
            }
            foreach ($fromPostgres ? ($table['checks'] ?? []) : [] as $check) {
                $lines[] = "constraint {$id($check['name'])} {$check['expression']}";
            }
            $name = $id($table['schema']).'.'.$id($table['name']);
            $sql[] = "create table {$name} (\n  ".implode(",\n  ", $lines)."\n);";
            foreach ($table['foreign_keys'] ?? [] as $key) {
                $to = $key['references'];
                foreach (['on_delete', 'on_update'] as $event) {
                    if (! in_array(strtolower($key[$event] ?? 'no action'), ['no action', 'restrict', 'cascade', 'set null', 'set default'], true)) {
                        throw self::refuse("Unknown foreign key action: {$key[$event]}");
                    }
                }
                $after[] = "alter table {$name} add constraint {$id($key['name'])} foreign key ({$list($key['columns'])}) references {$id($to['schema'])}.{$id($to['table'])} ({$list($to['columns'])}) on delete ".($key['on_delete'] ?? 'no action').' on update '.($key['on_update'] ?? 'no action').';';
            }
            foreach ($fromPostgres ? ($table['indexes'] ?? []) : [] as $index) {
                $after[] = rtrim($index['definition'], "; \n").';';
            }
        }

        return implode("\n", [...$sql, ...$after]);
    }

    /** A role gets exactly what a policy names for it */
    private function grantsSql(array $schema, array $policies): string
    {
        $sql = [];
        $names = [];
        foreach ($schema['tables'] as $table) {
            $name = Db::quote($table['schema']).'.'.Db::quote($table['name']);
            $names["{$table['schema']}.{$table['name']}"] = $name;
            $sql[] = "revoke all on {$name} from anon, authenticated;";
        }
        foreach ($policies as $policy) {
            $name = $names[($policy['schema'] ?? '').'.'.($policy['table'] ?? '')] ?? null;
            $roles = $policy['rule']['who'] ?? $policy['roles'] ?? [];
            $to = $roles === [] || in_array('public', $roles, true) ? ['anon', 'authenticated'] : array_values(array_intersect($roles, ['anon', 'authenticated']));
            $action = $policy['rule']['action'] ?? $policy['action'] ?? '';
            if ($name !== null && $to !== [] && in_array($action, ['select', 'insert', 'update', 'delete', 'all'], true)) {
                $sql[] = 'grant '.($action === 'all' ? 'select, insert, update, delete' : $action)." on {$name} to ".implode(', ', $to).';';
            }
        }

        return implode("\n", $sql);
    }
}
