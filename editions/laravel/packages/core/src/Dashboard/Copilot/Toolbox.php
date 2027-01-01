<?php

namespace Socket\Core\Dashboard\Copilot;

use Socket\Core\Dashboard\Advisors;
use Socket\Core\Dashboard\Audit;
use Socket\Core\Dashboard\Logs;
use Socket\Core\Data\Own;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;

/**
 * What Project Copilot can do. Every tool needs the role that the same information needs on the
 * dashboard's own pages: "like" names that address, and the rule of that address decides.
 */
final class Toolbox
{
    private const WALKTHROUGHS = [
        'connect', 'create-table', 'add-sources', 'create-knowledge-base', 'create-agent', 'create-orchestration', 'create-workflow', 'sql-query', 'create-storage-bucket', 'add-user', 'create-rls-policy',
        'schema-visualizer', 'database-functions', 'database-triggers', 'database-indexes', 'enable-extension', 'auth-providers', 'realtime-inspector', 'llm-provider-keys',
    ];

    /** Schemas of Socket and its services that nobody asks an assistant about */
    private const HIDDEN = ['information_schema', 'vault', 'pgsodium', 'pgsodium_masks', 'graphql', 'graphql_public', 'net', 'extensions', 'supabase_functions', 'supabase_migrations', 'storage_vectors', 'storage_catalog', 'socket'];

    private const LOGS = ['api' => 'api,rest,graphql', 'postgres' => 'database,jobs', 'auth' => 'auth', 'storage' => 'storage', 'realtime' => 'realtime', 'ai' => 'ai'];

    /** Statements after which something is gone, or open to more people than before */
    private const REMOVES = '/\b(drop|truncate|delete\s+from|revoke|grant|disable\s+(row\s+level\s+security|trigger|rule)|no\s+force\s+row|security\s+definer|alter\s+(role|user))\b|\b(using|check)\s*\(\s*true\s*\)/i';

    /** Texts, quoted names, bodies of functions, and comments, in the order they start */
    private const PIECES = '/\be\'(?:[^\'\\\\]|\\\\[\s\S]|\'\')*+\'|\'(?:[^\']|\'\')*+\'|"(?:[^"]|"")*+"|\$(\w*)\$[\s\S]*?\$\1\$|--[^\n]*|\/\*[\s\S]*?\*\//i';

    private const MOST_SQL = 20_000;

    private const MOST_CHANGES = 5;

    /** Which columns were kept from the model @var array<string,list<string>> */
    public array $left = [];

    public ?string $guide = null;

    private int $changes = 0;

    private Plain $plain;

    /**
     * @param \Closure(string,string):bool $may whether this person's role opens an address
     * @param \Closure(array,bool):void $propose keeps a change and shows it to the person
     * @param \Closure(string):void $showGuide starts a walkthrough on the person's screen
     */
    public function __construct(private Project $project, private Scope $scope, private bool $readRows, private \Closure $may, private \Closure $propose, private \Closure $showGuide)
    {
        $this->plain = new Plain($project);
    }

    /** @return array<string,array{description:string,parameters:array,label:string,run:\Closure(array):mixed}> what this person's Copilot can do */
    public function tools(): array
    {
        $ref = $this->project->ref();
        $object = fn (array $properties, array $required = []) => ['type' => 'object', 'properties' => $properties === [] ? new \stdClass : $properties, 'required' => $required, 'additionalProperties' => false];
        $tools = [
            'list_tables' => ['like' => ['GET', "/api/platform/pg-meta/{$ref}/tables"], 'label' => 'Looking at your tables…', 'run' => $this->listTables(...),
                'description' => 'Tables and views of this project, with about how many rows each has, and how many policies.',
                'parameters' => $object(['schema' => ['type' => 'string', 'description' => 'Only this schema']])],
            'describe_tables' => ['like' => ['GET', "/api/platform/pg-meta/{$ref}/policies"], 'label' => 'Reading columns and policies…', 'run' => $this->describe(...),
                'description' => 'Columns, keys, indexes, policies, triggers and API rights of up to 12 tables. Use it before you write SQL for a table.',
                'parameters' => $object(['tables' => ['type' => 'array', 'items' => ['type' => 'string'], 'maxItems' => 12, 'description' => 'Names with their schema, like public.orders']], ['tables'])],
            'list_objects' => ['like' => ['GET', "/api/platform/pg-meta/{$ref}/functions"], 'label' => 'Looking at your database…', 'run' => $this->objects(...),
                'description' => 'Database functions, extensions, enums, storage buckets, the policies of storage buckets, or what was imported and does not run here.',
                'parameters' => $object(['kind' => ['type' => 'string', 'enum' => ['functions', 'extensions', 'enums', 'buckets', 'bucket_policies', 'not_running']]], ['kind'])],
            'read_logs' => ['like' => ['GET', "/api/platform/projects/{$ref}/logs"], 'label' => 'Reading the logs…', 'run' => $this->logs(...),
                'description' => 'The newest log lines of one service of this project, at most 60, without the values in them. Socket writes down what went wrong, not every request. Errors of requests are in api.',
                'parameters' => $object(['service' => ['type' => 'string', 'enum' => array_keys(self::LOGS)], 'minutes' => ['type' => 'integer', 'description' => 'How far back, at most 10080. 60 if left out.'], 'containing' => ['type' => 'string', 'description' => 'Only lines with this text']], ['service'])],
            'check_project' => ['like' => ['GET', "/api/platform/projects/{$ref}/run-lints"], 'label' => 'Checking your project…', 'run' => $this->check(...),
                'description' => "The dashboard's own security and performance checks: policies that let everybody in, tables without a policy, missing and double indexes and the like.",
                'parameters' => $object(['kind' => ['type' => 'string', 'enum' => ['security', 'performance']]], ['kind'])],
            'read_rows' => ['like' => ['POST', "/api/platform/pg-meta/{$ref}/query"], 'label' => 'Reading rows…', 'run' => $this->rows(...),
                'description' => 'Reads at most '.Reading::MOST.' rows of one table, or counts and sums over them. A column that holds a secret by its name, or that an administrator keeps from you, cannot be read, compared or sorted by. Views are closed too. Prefer counts and sums over single rows of people. To follow a key into another table, read that table with "in".',
                'parameters' => Reading::schema()],
            'propose_change' => ['like' => ['POST', "/api/platform/pg-meta/{$ref}/query"], 'label' => 'Writing a change for you…', 'run' => $this->change(...),
                'description' => 'Shows SQL to the person with a Run button. This is the only way to change anything: tables, policies, functions, rows. It does not run here. The person reads it and presses Run or Dismiss, and you see the result with their next message. Send statements that belong together in one proposal, in the order they must run; they run together or not at all.',
                'parameters' => $object([
                    'title' => ['type' => 'string', 'description' => 'What it does, in a few words'], 'explanation' => ['type' => 'string', 'description' => 'What will be different afterwards, and what is lost, in one or two sentences'],
                    'sql' => ['type' => 'string', 'description' => 'Complete PostgreSQL. No BEGIN or COMMIT. End a change of rows with RETURNING, so that the person sees which rows it was.'],
                ], ['title', 'explanation', 'sql'])],
            'start_walkthrough' => ['like' => ['GET', "/api/platform/projects/{$ref}"], 'label' => 'Opening a walkthrough…', 'run' => $this->walk(...),
                'description' => 'Starts a guided tour that points at the right buttons on the screen. Use it when somebody asks how or where to do something themselves. One per answer.',
                'parameters' => $object(['id' => ['type' => 'string', 'enum' => self::WALKTHROUGHS]], ['id'])],
        ];
        if (! $this->readRows) {
            unset($tools['read_rows']);
        }

        return array_filter($tools, fn ($tool) => ($this->may)(...$tool['like']));
    }

    private static function word(array $given, string $name, int $most = 200): string
    {
        return is_string($given[$name] ?? null) ? mb_substr(trim($given[$name]), 0, $most) : '';
    }

    private function isShown(string $schema): bool
    {
        return ! in_array($schema, self::HIDDEN, true) && ! str_starts_with($schema, '_') && ! str_starts_with($schema, 'pg_');
    }

    private function listTables(array $given): array
    {
        $schema = self::word($given, 'schema');
        $catalog = $this->project->catalog();
        $db = $this->project->db;
        $sizes = [];
        foreach ($db->all($db->mysql ? "select table_name as name, table_rows as many from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE'"
            : "select n.nspname || '.' || c.relname as name, greatest(c.reltuples, 0)::bigint as many from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p')") as $row) {
            $row = array_change_key_case($row);
            $sizes[$row['name']] = (int) $row['many'];
        }
        $found = [];
        foreach ($catalog->tables as $key => $table) {
            if (! $this->isShown($table['schema']) || ($schema !== '' && $table['schema'] !== $schema)) {
                continue;
            }
            $found[] = ['schema' => $table['schema'], 'name' => $table['name'], 'kind' => $table['kind'] === 'view' && ! empty($table['materialized']) ? 'materialized view' : $table['kind']]
                + ($table['kind'] === 'view' ? [] : ['about_rows' => $sizes[$db->mysql ? $table['phys'] : $key] ?? null, 'policies' => count($catalog->policies[$key] ?? [])])
                + ($table['comment'] === null ? [] : ['comment' => $table['comment']]);
        }
        usort($found, fn ($a, $b) => [$a['schema'] !== 'public', $a['schema'], $a['name']] <=> [$b['schema'] !== 'public', $b['schema'], $b['name']]);

        return count($found) > 300 ? ['tables' => array_slice($found, 0, 300), 'and' => (count($found) - 300).' more. Ask for one schema.'] : $found;
    }

    private function describe(array $given): array
    {
        $names = array_values(array_filter(is_array($given['tables'] ?? null) ? $given['tables'] : [], fn ($name) => is_string($name) && $name !== ''));
        $names !== [] || Scope::no('Send names of tables, like ["public.orders"].');
        $catalog = $this->project->catalog();
        $found = [];
        foreach (array_slice($names, 0, 12) as $name) {
            $key = str_contains($name, '.') ? $name : "public.{$name}";
            $table = $catalog->tables[$key] ?? null;
            if ($table === null || ! $this->isShown($table['schema'])) {
                $found[] = ['name' => $key, 'error' => 'There is no such table'];

                continue;
            }
            $rights = [];
            foreach (['anon', 'authenticated'] as $role) {
                foreach (Catalog::TABLE_RIGHTS as $right) {
                    $columns = $catalog->grantedColumns($key, $role, $right);
                    $columns === [] || $rights[] = "{$role}: {$right}".($columns === null ? '' : ' of '.implode(', ', $columns));
                }
            }
            // Values that somebody wrote into a rule about a kept column would tell what is in it
            $kept = $table['kind'] === 'view' ? $this->scope->names() : array_keys($this->scope->kept($table));
            $plain = fn (?string $sql) => $this->plainly($sql, $kept);
            $value = fn (array $column, string $part) => $this->plainly($column[$part] ?? null, $kept, in_array($column['name'], $kept, true));
            $found[] = array_filter([
                'schema' => $table['schema'], 'name' => $table['name'], 'kind' => $table['kind'], 'comment' => $table['comment'],
                'columns' => array_values(array_map(fn ($column) => array_filter(['name' => $column['name'], 'type' => $column['type'], 'nullable' => $column['nullable'], 'default' => $value($column, 'default'), 'identity' => $column['identity'], 'generated' => $value($column, 'generated'), 'enum' => $catalog->enumOf($column['type'])], fn ($value) => $value !== null), $table['columns'])),
                'primary_key' => $table['pk'], 'unique' => array_values(array_map(fn ($one) => ['name' => $one['name'], 'columns' => $one['columns']], $table['unique'])),
                'foreign_keys' => array_values(array_map(fn ($one) => ['name' => $one['name'], 'columns' => $one['columns'], 'to' => implode('.', $one['ref']).' ('.implode(', ', $one['refcols']).')', 'on_delete' => $one['delete'] ?? null], $table['fks'])),
                'checks' => array_values(array_map(fn ($one) => ['name' => $one['name'], 'rule' => $plain($one['expr'])], $table['checks'])),
                'indexes' => array_values(array_map(fn ($one) => ['name' => $one['name'], 'unique' => $one['unique'], 'method' => $one['method'], 'columns' => array_map(fn ($column) => $column['name'] ?? $plain($column['expr']), $one['columns']), 'where' => $plain($one['where'])], $table['indexes'])),
                'policies' => $this->policies($key, $kept),
                // What a trigger hands to its function stays out, since it can hold anything
                'triggers' => array_values(array_map(fn ($one) => ['name' => $one['name'], 'runs' => "{$one['timing']} ".implode(' or ', $one['events'])." for each {$one['each']}", 'function' => implode('.', (array) $one['function']).'('.(count($one['args'] ?? []) === 0 ? '' : count($one['args']).' values, left out').')'], $catalog->triggers[$key] ?? [])),
                'api_rights' => $rights,
                'sql' => $table['kind'] === 'view' ? Safe::clip((string) $plain($table['sql']), 1500) : null,
            ], fn ($value) => $value !== null && $value !== []);
        }

        return $found;
    }

    /** @var ?array<string,true> */
    private ?array $known = null;

    /** SQL that somebody wrote, without the values that could tell a secret @param list<string|int> $kept */
    private function plainly(?string $sql, array $kept, bool $own = false): ?string
    {
        if ($this->known === null) {
            $catalog = $this->project->catalog();
            $names = [...$catalog->schemas, ...array_keys($catalog->extensions)];
            foreach ($catalog->tables as $table) {
                array_push($names, $table['schema'], $table['name'], ...array_map(fn ($name) => (string) $name, array_keys($table['columns'])));
            }
            foreach ([...array_keys($catalog->functions), ...array_keys($catalog->enums)] as $name) {
                array_push($names, ...explode('.', $name));
            }
            $this->known = array_fill_keys(array_map(fn ($name) => mb_strtolower((string) $name), $names), true);
        }

        return Safe::definition($sql, $kept, $this->known, $own);
    }

    /** @param list<string|int> $kept columns whose values stay out */
    private function policies(string $key, array $kept): array
    {
        return array_values(array_map(fn ($one) => array_filter([
            'name' => $one['name'], 'for' => $one['action'], 'to' => $one['roles'] === [] ? ['public'] : $one['roles'], 'permissive' => $one['permissive'], 'using' => $this->plainly($one['using'], $kept), 'with_check' => $this->plainly($one['check'], $kept),
            'does_not_run_here' => $one['off'] ?? null,
        ], fn ($value) => $value !== null), $this->project->catalog()->policies[$key] ?? []));
    }

    private function objects(array $given): array
    {
        $catalog = $this->project->catalog();
        $found = [];
        switch (self::word($given, 'kind')) {
            case 'functions':
                $names = $this->scope->names();
                foreach ($catalog->functions as $list) {
                    foreach ($list as $one) {
                        if (! Catalog::isReserved($one['schema'])) {
                            $found[] = array_filter(['schema' => $one['schema'], 'name' => $one['name'], 'arguments' => implode(', ', array_map(fn ($argument) => trim(($argument['name'] ?? '').' '.$argument['type']), $one['args'])), 'returns' => ($one['setof'] ? 'setof ' : '').$one['returns'],
                                'language' => $one['language'], 'security_definer' => $one['definer'], 'may_call' => $one['grants'] ?? null, 'does_not_run_here' => $one['off'] ?? null, 'definition' => Safe::clip((string) $this->plainly($one['sql'] ?? $one['body'], $names, Definition::names(implode(' ', array_map(fn ($name) => '"'.str_replace('"', '""', $name).'"', [$one['name'], ...array_column($one['args'], 'name')])), $names, true)), 1500)], fn ($value) => $value !== null);
                        }
                    }
                }

                return array_slice($found, 0, 60);
            case 'extensions':
                return array_map(fn ($name, $one) => ['name' => $name, 'schema' => $one['schema'] ?? null], array_keys($catalog->extensions), $catalog->extensions);
            case 'enums':
                return array_slice(array_map(fn ($name, $values) => ['name' => $name, 'values' => $values], array_keys($catalog->enums), $catalog->enums), 0, 100);
            case 'buckets':
                return array_map(fn ($row) => ['id' => $row['id'], 'name' => $row['name'], 'public' => (bool) $row['public'], 'file_size_limit' => $row['file_size_limit'], 'allowed_mime_types' => $row['allowed_mime_types']], array_slice((new Own($this->project))->all('storage.buckets', [], 'name'), 0, 100));
            case 'bucket_policies':
                return array_merge(...array_map(fn ($key) => array_map(fn ($one) => ['on' => $key] + $one, $this->policies($key, $this->scope->names())), ['storage.buckets', 'storage.objects']));
            case 'not_running':
                return array_map(fn ($one) => ['kind' => $one['kind'], 'name' => $one['name'], 'why' => $one['reason']], array_slice($catalog->stored, 0, 100));
            default:
                Scope::no('There is no such kind.');
        }
    }

    private function logs(array $given): array
    {
        $services = self::LOGS[self::word($given, 'service')] ?? Scope::no('There is no such service.');
        $back = max(1, min(10_080, is_numeric($given['minutes'] ?? null) ? (int) $given['minutes'] : 60));
        $reply = (new Logs($this->project))->answer(false, new Request('GET', '/', http_build_query(['service' => $services, 'from' => gmdate('c', time() - 60 * $back), 'limit' => 300])));
        // Whether a search finds something tells of a value too, so it comes after they are out
        $wanted = mb_strtolower(self::word($given, 'containing'));
        $found = [];
        foreach (json_decode((string) $reply->body, true)['lines'] ?? [] as $line) {
            $message = Safe::clip($this->plain->line((string) $line['message']) ?? Plain::LEFT_OUT, 400);
            if ($wanted === '' || str_contains(mb_strtolower($message), $wanted)) {
                $found[] = ['time' => $line['time'], 'level' => $line['level'], 'service' => $line['service'], 'message' => $message];
            }
        }

        return array_slice($found, 0, 60);
    }

    private function check(array $given): array
    {
        $category = self::word($given, 'kind') === 'performance' ? 'PERFORMANCE' : 'SECURITY';

        return array_map(fn ($one) => ['title' => $one['title'], 'level' => $one['level'], 'detail' => $one['detail']], array_slice(array_values(array_filter((new Advisors($this->project))->look(), fn ($one) => $one['categories'] === [$category])), 0, 40));
    }

    private function rows(array $given): array
    {
        $read = (new Reading($this->project, $this->scope))->read($given);
        foreach ($read['left_out'] ?? [] as ['table' => $table, 'columns' => $columns]) {
            $this->left[$table] = $columns;
        }

        return $read;
    }

    private function change(array $given): array
    {
        $title = self::word($given, 'title', 120);
        $sql = is_string($given['sql'] ?? null) ? trim($given['sql']) : '';
        $title !== '' && $sql !== '' || Scope::no('Send a title and the SQL.');
        strlen($sql) <= self::MOST_SQL && ! str_contains($sql, "\0") || Scope::no('This is too long for one proposal. Split it.');
        // Statements run together. These would end that halfway.
        foreach (explode(';', self::without($sql, true)) as $part) {
            preg_match('/^\s*(begin|commit|end|rollback|abort|start\s+transaction|savepoint)\b/i', $part) !== 1 || Scope::no('Leave out BEGIN, COMMIT and ROLLBACK.');
        }
        ++$this->changes <= self::MOST_CHANGES || Scope::no('That is enough for one answer. Offer the rest next.');
        ($this->propose)(['title' => $title, 'explanation' => self::word($given, 'explanation', 1000), 'sql' => $sql], self::removes($sql) && ! Audit::reads($sql));

        return ['shown' => true, 'ran' => false, 'say' => 'It is on the screen and waits for the person. Nothing has changed yet, so do not say that it has.'];
    }

    /** SQL without comments, and without texts and the bodies of functions when these are not wanted either */
    private static function without(string $sql, bool $bodies): string
    {
        return preg_replace_callback(self::PIECES, fn ($piece) => $piece[0][0] === '"' || (! $bodies && ! str_starts_with($piece[0], '--') && ! str_starts_with($piece[0], '/*')) ? $piece[0] : ' ', $sql) ?? $sql;
    }

    /** Whether something is gone afterwards, or open to more people. An UPDATE of every row counts too. */
    public static function removes(string $sql): bool
    {
        if (preg_match(self::REMOVES, self::without($sql, false)) !== 0) {
            return true;
        }
        foreach (explode(';', self::without($sql, true)) as $part) {
            if (preg_match('/\bupdate\b[\s\S]*\bset\b/i', $part) && ! preg_match('/\bwhere\b/i', $part)) {
                return true;
            }
        }

        return false;
    }

    private function walk(array $given): array
    {
        $id = self::word($given, 'id');
        in_array($id, self::WALKTHROUGHS, true) || Scope::no('There is no such walkthrough.');
        if ($this->guide !== null) {
            return ['started' => false, 'say' => 'Another walkthrough was started in this answer. Offer this one next.'];
        }
        ($this->showGuide)($this->guide = $id);

        return ['started' => $id];
    }
}
