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
        $functions = $triggers = $views = [];
        foreach ($dump->sorted($this->catalog->functions) as $key => $overloads) {
            foreach ($in($key) ? $overloads : [] as $function) {
                $functions[] = ['schema' => $function['schema'], 'name' => $function['name'], 'arguments' => Dump::arguments($function), 'language' => $function['language']];
            }
        }
        foreach ($dump->sorted($this->catalog->triggers) as $key => $list) {
            foreach ($in($key) ? $dump->byName($list) : [] as $trigger) {
                [$schema, $table] = explode('.', $key, 2);
                $triggers[] = ['schema' => $schema, 'table' => $table, 'name' => $trigger['name']];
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
            'schema/postgres.sql' => $dump->sql($schemas, closeKept: $this->project->db->mysql),
            'schema/postgres-only.json' => $json(['extensions' => $extensions, 'functions' => $functions, 'triggers' => $triggers, 'views' => $views, 'columns' => $odd,
                'policies' => array_map(fn ($policy) => array_intersect_key($policy, array_flip(['schema', 'table', 'name'])), array_values(array_filter($policies, fn ($policy) => $policy['postgres_only'])))]),
            'policies/policies.json' => $json($policies), 'storage/buckets.json' => $json($buckets),
            'realtime/tables.json' => $json(array_map(fn ($key) => array_combine(['schema', 'table'], explode('.', $key, 2)), $realtime)),
            'functions/functions.json' => $json([]), 'auth/settings.json' => $json((object) $authSettings),
        ];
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
            '# A Socket project bundle. It holds no keys, passwords or secrets.', 'format = '.self::FORMAT, '',
            '[project]', "name = {$value($this->project->config['name'])}", "ref = {$value($this->project->ref())}", '',
            // Whatever the database is, a bundle's SQL is Postgres's, so a Postgres install can run all of it
            '[source]', 'edition = "php"', "version = {$value(Api::VERSION)}", 'engine = "postgres"', "engine_version = {$value($this->project->db->mysql ? '15' : $this->project->db->version)}", "database = {$value(self::database($this->project->db))}", 'exported_at = '.$value(gmdate('Y-m-d\TH:i:s.000\Z')), '',
            '[contents]', "schemas = {$value($schemas)}", 'tables = '.count($tables), 'policies = '.count($policies), 'functions = '.count($functions), 'buckets = '.count($buckets),
            // On MySQL and MariaDB such a view asks for the rights of its reader. On Postgres it shows all of it.
            "closed_materialized_views = {$value($dump->closed)}",
            'seed = '.($seed ? 'true' : 'false'), "seed_skipped = {$value($skipped)}", '',
        ]);

        return ['format' => self::FORMAT, 'files' => $files];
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

    public function import(mixed $envelope, string $mode, bool $dry): array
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
            foreach ($schemas as $name) {
                $sql[] = 'drop schema if exists '.Db::quote($name).' cascade;';
                $sql[] = 'create schema if not exists '.Db::quote($name).';';
            }
        }
        $fromPostgres = ($manifest['source']['engine'] ?? 'postgres') === 'postgres';
        $whole = $fromPostgres && isset($files['schema/postgres.sql']);
        if (! $whole) {
            // Rows in parts stand in the whole table, and how it was split can't be said here
            $schema['tables'] = array_values(array_filter($schema['tables'], fn ($table) => ! isset($table['part_of'])));
        }
        $sql[] = $whole ? $files['schema/postgres.sql'] : $this->tablesSql($schema, $fromPostgres)."\n".$this->grantsSql($schema, $policies);
        $whole && array_push($sql, ...$this->shut($files['schema/postgres.sql'], $mode === 'replace' ? $schemas : array_diff($schemas, $this->catalog->schemas)));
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
        $rows = new Rows($this->project);
        $rows->import(implode("\n\n", $sql), $dry, $publish, $seeds, fn () => $this->saveBuckets($buckets));

        return [
            'imported' => ! $dry, 'dry_run' => $dry, 'mode' => $mode,
            'summary' => ['schemas' => $schemas, 'tables' => count($schema['tables']), 'policies' => count($policies), 'buckets' => count($buckets), 'seeded_tables' => array_keys($seeds)],
            // A view shows no more than its reader may see in the tables, also one that showed everything where it comes from
            'closed_views' => $whole ? $this->closedViews($files['schema/postgres.sql'], $manifest['contents']['closed_materialized_views'] ?? []) : [],
        ];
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
