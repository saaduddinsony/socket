<?php

namespace Socket\Core\Branch;

use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Dump;
use Socket\Core\Schema\Values;

/**
 * What a project is made of at one moment, as a flat list of named things. A merge compares such lists.
 *
 * Each has a "def", which says whether two of them are the same, and may have an "aside", which the
 * statements need and the comparison leaves out.
 */
final class Snapshot
{
    /** Socket's own tables whose policies and rights belong to the app */
    private const OPEN = ['storage.objects', 'storage.buckets', 'realtime.messages'];

    /** @var array<string,array> */
    private array $objects = [];

    private function __construct(private Project $project, private Catalog $catalog, private Dump $dump) {}

    /** @return array<string,array> */
    public static function of(Project $project): array
    {
        $project->engine()->refresh();
        $snapshot = new self($project, $project->catalog(), new Dump($project->catalog()));
        $snapshot->fill();

        return $snapshot->objects;
    }

    public static function key(string $kind, ?string ...$names): string
    {
        return $kind.':'.implode('.', array_map(fn ($name) => '"'.str_replace('"', '""', $name).'"', array_filter($names, fn ($name) => $name !== null && $name !== '')));
    }

    private function add(string $kind, ?string $schema, ?string $table, string $name, array $def, int $order = 0, array $aside = []): void
    {
        $this->objects[self::key($kind, $schema, $table, $name)] = ['kind' => $kind, 'schema' => $schema, 'table' => $table, 'name' => $name, 'order' => $order, 'def' => $def] + ($aside === [] ? [] : ['aside' => $aside]);
    }

    private function fill(): void
    {
        $catalog = $this->catalog;
        $own = $catalog->ownSchemas();
        $in = fn (string $key) => in_array(explode('.', $key, 2)[0], $own, true);
        foreach ($own as $schema) {
            $this->add('schema', null, null, $schema, []);
            if (isset($catalog->defaults[$schema])) {
                $this->add('defaults', null, null, $schema, ['tables' => self::rights($catalog->defaultRights($schema)), 'functions' => self::callers($catalog->defaultCallers($schema))]);
            }
        }
        foreach ($catalog->extensions as $name => $about) {
            $this->add('extension', null, null, $name, ['schema' => $about['schema'] ?? null]);
        }
        foreach ($catalog->enums as $key => $labels) {
            $in($key) && $this->add('enum', ...[...self::split($key), ['labels' => $labels]]);
        }
        $order = 0;
        foreach ($catalog->types as $key => $sql) {
            $in($key) && $this->add('type', ...[...self::split($key), ['sql' => $sql], ++$order, ['domain' => str_starts_with($sql, 'create domain')]]);
        }
        foreach ($catalog->sequences as $key => $start) {
            $in($key) && $this->add('sequence', ...[...self::split($key), ['start' => $start]]);
        }
        $keys = $this->project->db->mysql ? [] : array_column($this->project->db->all("select n.nspname || '.' || r.relname as name, c.conname from pg_constraint as c join pg_class as r on r.oid = c.conrelid join pg_namespace as n on n.oid = r.relnamespace where c.contype = 'p'"), 'conname', 'name');
        $order = 0;
        foreach ($catalog->tables as $key => $table) {
            $order++;
            if ($in($key)) {
                $table['kind'] === 'view' ? $this->view($table, $order) : $this->table($table, $order, $keys[$key] ?? "{$table['name']}_pkey");
            }
            if ($in($key) || $table['schema'] === 'pgmq' || in_array($key, self::OPEN, true)) {
                $rights = ['roles' => self::rights($catalog->grants[$key] ?? []), 'columns' => self::sorted($catalog->columnGrants[$key] ?? [])];
                // The tables of a queue come with it, and give nothing away by themselves
                $table['schema'] === 'pgmq' && $rights === ['roles' => [], 'columns' => []] || $this->add('grant', $table['schema'], null, $table['name'], $rights);
                foreach ($catalog->policies[$key] ?? [] as $policy) {
                    $this->add('policy', $table['schema'], $table['name'], $policy['name'], ['sql' => rtrim(Dump::policy($table, $policy), ';')]);
                }
            }
            foreach (array_filter($catalog->triggers[$key] ?? [], fn ($one) => ! isset($one['above'])) as $trigger) {
                if ($in($key) || in_array($trigger['function'][0] ?? 'public', $own, true)) {
                    $this->add('trigger', $table['schema'], $table['name'], $trigger['name'], ['sql' => Dump::trigger(Dump::name($table['schema'], $table['name']), $trigger)]);
                }
            }
        }
        $order = 0;
        foreach ($catalog->functions as $key => $overloads) {
            foreach ($in($key) ? $overloads : [] as $function) {
                $inputs = implode(', ', array_map(fn ($arg) => $arg['type'], array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out')));
                $this->add('function', $function['schema'], null, "{$function['name']}({$inputs})", [
                    'sql' => preg_replace('/^\s*create\s+(or\s+replace\s+)?/i', 'create or replace ', rtrim($function['sql'], "; \n")), 'callers' => self::callers($function['grants']),
                ], ++$order, ['name' => Dump::name($function['schema'], $function['name'])."({$inputs})", 'shape' => [$function['returns'], $function['setof'], $function['table'], array_map(fn ($arg) => [$arg['name'], $arg['mode']], $function['args'])]]);
            }
        }
        foreach ($catalog->publication as $key) {
            $in($key) && $this->add('publication', ...[...explode('.', $key, 2), 'supabase_realtime', []]);
        }
        if (isset($catalog->tables['pgmq.meta'])) {
            foreach ($this->project->db->column($this->project->sql('select queue_name from {pgmq.meta} order by queue_name')) as $name) {
                $this->add('queue', null, null, $name, []);
            }
        }
        foreach ($this->project->db->all($this->project->sql('select id, name, public, file_size_limit, allowed_mime_types from {storage.buckets} order by id')) as $row) {
            $types = $row['allowed_mime_types'];
            $types = is_string($types) ? (str_starts_with($types, '{') ? Values::parseArray($types) : json_decode($types, true)) : $types;
            $this->add('bucket', null, null, $row['id'], ['name' => $row['name'], 'public' => (bool) $row['public'], 'limit' => $row['file_size_limit'] === null ? null : (int) $row['file_size_limit'], 'types' => $types ?: null]);
        }
        ksort($this->objects, SORT_STRING);
    }

    /** @return array{0:string,1:null,2:string} the schema, no table, and the name */
    private static function split(string $key): array
    {
        [$schema, $name] = explode('.', $key, 2);

        return [$schema, null, $name];
    }

    private static function sorted(array $value): array
    {
        foreach ($value as &$part) {
            is_array($part) && $part = self::sorted($part);
        }
        array_is_list($value) ? sort($value) : ksort($value, SORT_STRING);

        return $value;
    }

    private static function rights(array $grants): array
    {
        return self::sorted(array_filter(array_intersect_key($grants, ['anon' => 1, 'authenticated' => 1])));
    }

    private static function callers(array $roles): array
    {
        // What everybody may call, these two may call
        return self::sorted(in_array('public', $roles, true) ? ['public'] : array_values(array_intersect($roles, ['anon', 'authenticated'])));
    }

    private function view(array $table, int $order): void
    {
        $this->add('view', $table['schema'], null, $table['name'], ['sql' => rtrim($table['sql'], "; \n"), 'materialized' => ! empty($table['materialized']), 'comment' => $table['comment'] ?? null] + (empty($table['options']) ? [] : ['options' => $table['options']]), $order);
    }

    private function table(array $table, int $order, string $key): void
    {
        [$schema, $name] = [$table['schema'], $table['name']];
        // A part of a table says only whose part it is. The rest comes with the table.
        $this->add('table', $schema, null, $name, ['comment' => $table['comment']] + array_intersect_key($table, ['within' => 1, 'parted' => 1]), $order);
        $own = fn (array $items) => array_filter($items, fn ($item) => ! isset($item['above']));
        $unchecked = fn (array $item) => isset($item['unchecked']) ? ' not valid' : '';
        $at = 0;
        foreach (isset($table['within']) ? [] : $table['columns'] as $column) {
            $this->add('column', $schema, $name, $column['name'], [
                'type' => $this->dump->type($column['type']), 'nullable' => $column['nullable'], 'default' => $column['identity'] === null && $column['generated'] === null ? $column['default'] : null, 'identity' => $column['identity'], 'generated' => $column['generated'], 'comment' => $column['comment'] ?? null,
            ], ++$at, ['clause' => $this->dump->column($column)]);
        }
        if ($table['pk'] !== [] && ! isset($table['pk_is']['above'])) {
            $this->add('constraint', $schema, $name, 'primary key', ['type' => 'p', 'sql' => $table['pk_is']['def'] ?? 'primary key ('.implode(', ', array_map(Dump::id(...), $table['pk'])).')'], 0, ['name' => $key]);
        }
        foreach ($own($table['unique']) as $unique) {
            $this->add('constraint', $schema, $name, $unique['name'], ['type' => 'u', 'sql' => $unique['def'] ?? 'unique ('.implode(', ', array_map(Dump::id(...), $unique['columns'])).')']);
        }
        foreach ($own($table['checks']) as $check) {
            $this->add('constraint', $schema, $name, $check['name'], ['type' => 'c', 'sql' => Dump::check($check).$unchecked($check)]);
        }
        foreach ($own($table['excludes'] ?? []) as $item) {
            $this->add('constraint', $schema, $name, $item['name'], ['type' => 'x', 'sql' => $item['def']]);
        }
        foreach ($own($table['fks']) as $foreign) {
            $this->add('constraint', $schema, $name, $foreign['name'], ['type' => 'f', 'sql' => Dump::foreign($foreign).$unchecked($foreign)]);
        }
        foreach ($own($table['indexes']) as $index) {
            $this->add('index', $schema, $name, $index['name'], ['sql' => Dump::index($table, $index)]);
        }
    }
}
