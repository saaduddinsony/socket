<?php

namespace Socket\Core\Branch;

use Socket\Core\Schema\Dump;
use Socket\Core\Support\Json;

/**
 * Works out what a merge would do, without touching a database.
 *
 * It gets what the changes come from (source) and where they go (target), each now and as it was
 * when the two last agreed. Only what changed on the source since then is carried over, so changes
 * made on the target in the meantime are kept. Where both sides changed the same thing in different
 * ways, that is a conflict and a person decides.
 */
final class Plan
{
    /** @var list<array{id:string,key:string,kind:string,action:string,title:string,sql:list<string>,destructive:bool,warning?:string}> */
    public array $steps = [];

    /** @var list<array{key:string,kind:string,title:string,source:string,target:string,ifSourceWins:string}> */
    public array $conflicts = [];

    /** @var list<array{key:string,title:string,reason:string}> differences that are left alone */
    public array $notes = [];

    /** The whole script, in the order it runs */
    public string $sql = '';

    /** Changes when anything about the plan changes */
    public string $hash = '';

    /** @var array<string,true> what is carried over */
    public array $selected = [];

    private const PARTS = ['column', 'constraint', 'index', 'trigger', 'policy', 'publication'];

    private const WORDS = [
        'schema' => 'schema', 'defaults' => 'default permissions in schema', 'extension' => 'extension', 'enum' => 'list type', 'type' => 'type', 'sequence' => 'sequence', 'table' => 'table', 'column' => 'column', 'constraint' => 'rule', 'index' => 'index',
        'view' => 'view', 'function' => 'function', 'trigger' => 'trigger', 'policy' => 'access policy', 'grant' => 'permissions on', 'publication' => 'live updates for', 'queue' => 'queue', 'bucket' => 'storage bucket',
    ];

    /** Conversions that keep every stored value as it is */
    private const WIDER = [
        'smallint' => ['integer', 'bigint', 'numeric', 'text'], 'integer' => ['bigint', 'numeric', 'text'], 'bigint' => ['numeric', 'text'], 'real' => ['double precision', 'text'],
        'character varying' => ['text'], 'varchar' => ['text'], 'character' => ['text'], 'uuid' => ['text'], 'date' => ['text'], 'boolean' => ['text'],
    ];

    /** @var list<array> */
    private array $drafts = [];

    /** @var array<string,true> */
    private array $created = [];

    /** @var array<string,true> */
    private array $dropped = [];

    /**
     * @param  array<string,array>  $source  @param array<string,array> $target now
     * @param  array<string,array>  $sourceBase  @param array<string,array> $targetBase when they last agreed
     * @param  array<string,string>  $choices  a person's choice for each conflict: source or target
     * @param  string  $where  where the changes go, for the wording of warnings
     */
    public function __construct(private array $source, private array $target, array $sourceBase, array $targetBase, array $choices = [], private string $where = 'production')
    {
        $undecided = [];
        foreach (array_keys($source + $target + $sourceBase + $targetBase) as $key) {
            $s = $source[$key] ?? null;
            $t = $target[$key] ?? null;
            if (self::same($s, $sourceBase[$key] ?? null) || self::same($s, $t)) {
                continue;
            }
            if (! self::same($t, $targetBase[$key] ?? null) && ($choices[$key] ?? '') !== 'source') {
                ($choices[$key] ?? '') === 'target' || $undecided[] = $key;

                continue;
            }
            $this->selected[$key] = true;
        }
        // A table that is made or removed takes its columns, rules, indexes and policies with it
        foreach ($this->selected as $key => $_) {
            if (($source[$key] ?? $target[$key])['kind'] === 'table') {
                isset($source[$key]) ? (isset($target[$key]) || $this->created[$key] = true) : $this->dropped[$key] = true;
            }
        }
        foreach ($source as $key => $object) {
            if (isset($this->created[$this->owner($object)]) && ! isset($target[$key])) {
                $this->selected[$key] = true;
            }
        }
        ksort($this->selected, SORT_STRING);
        foreach ($this->selected as $key => $_) {
            $this->step($key, $source[$key] ?? null, $target[$key] ?? null);
        }
        sort($undecided, SORT_STRING);
        foreach ($undecided as $key) {
            $s = $source[$key] ?? null;
            $t = $target[$key] ?? null;
            $object = $s ?? $t;
            if (isset($this->dropped[$this->owner($object)])) {
                continue; // it goes with its table
            }
            $this->conflicts[] = [
                'key' => $key, 'kind' => $object['kind'], 'title' => $this->title($object), 'source' => self::change($sourceBase[$key] ?? null, $s), 'target' => self::change($targetBase[$key] ?? null, $t),
                'ifSourceWins' => $s === null ? "It is removed from {$where}." : ($t === null ? "It is added to {$where} again." : "The version in {$where} is replaced."),
            ];
        }
        $this->order();
        ksort($choices, SORT_STRING);
        $this->hash = hash('sha256', Json::encode([$this->sql, array_column($this->conflicts, 'key'), $choices]));
    }

    public static function same(?array $a, ?array $b): bool
    {
        return $a === null || $b === null ? $a === $b : $a['def'] == $b['def'] && Json::encode(self::ordered($a['def'])) === Json::encode(self::ordered($b['def']));
    }

    /** What went through a file may have its fields in another order. A list keeps its own. */
    private static function ordered(array $value): array
    {
        array_is_list($value) || ksort($value, SORT_STRING);

        return array_map(fn ($part) => is_array($part) ? self::ordered($part) : $part, $value);
    }

    private static function change(?array $before, ?array $after): string
    {
        return $before === null ? 'added' : ($after === null ? 'removed' : 'changed');
    }

    private function owner(array $object): string
    {
        return match (true) {
            in_array($object['kind'], self::PARTS, true) => Snapshot::key('table', $object['schema'], $object['table']),
            $object['kind'] === 'grant' => Snapshot::key('table', $object['schema'], $object['name']),
            default => '',
        };
    }

    private static function plain(array $object): string
    {
        return implode('.', array_filter([$object['schema'], $object['table'], $object['name']], fn ($part) => $part !== null && $part !== ''));
    }

    private function title(array $object): string
    {
        return self::WORDS[$object['kind']].' '.($object['kind'] === 'publication' ? "{$object['schema']}.{$object['table']}" : self::plain($object));
    }

    private function add(string $key, array $object, string $action, string $title, array $parts, ?string $warning = null, bool $destructive = false): void
    {
        if ($parts !== []) {
            $this->drafts[] = ['parts' => $parts, 'step' => ['id' => "{$action}:{$key}", 'key' => $key, 'kind' => $object['kind'], 'action' => $action, 'title' => $title, 'sql' => [], 'destructive' => $destructive] + ($warning === null ? [] : ['warning' => $warning])];
        }
    }

    private function note(string $key, array $object, string $reason): void
    {
        $this->notes[] = ['key' => $key, 'title' => $this->title($object), 'reason' => $reason];
    }

    /** @return list<array{0:int,1:int,2:string}> phase, order, statement */
    private static function part(int $phase, int $order, string ...$sql): array
    {
        return array_map(fn ($text) => [$phase, $order, $text], $sql);
    }

    /** One change, as the statements that make it. A phase says when they run: removals first, then what is added. */
    private function step(string $key, ?array $s, ?array $t): void
    {
        $object = $s ?? $t;
        $kind = $object['kind'];
        $owner = $this->owner($object);
        if (isset($this->dropped[$owner]) || (isset($this->created[$owner]) && $kind === 'column')) {
            return; // the table's own step does it
        }
        $order = $object['order'];
        $plain = self::plain($object);
        $word = self::WORDS[$kind];
        $name = Dump::name($object['schema'] ?? 'public', $object['name']);
        $table = $object['table'] === null ? '' : Dump::name($object['schema'], $object['table']);
        $id = Dump::id($object['name']);
        $def = $s['def'] ?? [];
        $old = $t['def'] ?? [];
        $part = fn (int $phase, string ...$sql) => self::part($phase, $order, ...$sql);
        $simple = function (array $create, array $drop, bool $replace = true) use ($key, $object, $s, $t, $word, $plain) {
            match (true) {
                $t === null => $this->add($key, $object, 'create', "Add {$word} {$plain}", $create),
                $s === null => $this->add($key, $object, 'drop', "Remove {$word} {$plain}", $drop),
                default => $this->add($key, $object, 'alter', "Change {$word} {$plain}", $replace ? [...$drop, ...$create] : $create),
            };
        };
        switch ($kind) {
            case 'schema':
                $simple($part(30, "create schema if not exists {$id}"), $part(74, "drop schema {$id}"));
                break;

            case 'defaults':
                $sql = [];
                foreach (['anon', 'authenticated'] as $role) {
                    $rights = $def['tables'][$role] ?? [];
                    $sql[] = "alter default privileges in schema {$id} revoke all on tables from {$role}";
                    $rights === [] || $sql[] = "alter default privileges in schema {$id} grant ".implode(', ', $rights)." on tables to {$role}";
                }
                $sql[] = "alter default privileges in schema {$id} revoke execute on functions from public, anon, authenticated";
                ($def['functions'] ?? []) === [] || $sql[] = "alter default privileges in schema {$id} grant execute on functions to ".implode(', ', $def['functions']);
                $s === null || $this->add($key, $object, 'alter', "Change the {$word} {$plain}", $part(64, ...$sql));
                break;

            case 'extension':
                if ($s !== null && $t !== null) {
                    $this->note($key, $object, 'The extension sits in another schema on each side. Move it by hand.');
                } elseif ($s !== null) {
                    $this->add($key, $object, 'create', "Turn on extension {$plain}", $part(31, "create extension if not exists {$id}".($def['schema'] === null || $object['name'] === 'pgmq' ? '' : ' with schema '.Dump::id($def['schema']))));
                } else {
                    $this->add($key, $object, 'drop', "Turn off extension {$plain}", $part(73, "drop extension if exists {$id}"), "Turning off an extension removes the data it keeps in {$this->where}.", true);
                }
                break;

            case 'enum':
                if ($s === null || $t === null) {
                    $simple($part(32, "create type {$name} as enum (".implode(', ', array_map(fn ($one) => Dump::text($one), $def['labels'] ?? [])).')'), $part(71, "drop type {$name}"));
                    break;
                }
                if (array_values(array_intersect($def['labels'], $old['labels'])) !== $old['labels']) {
                    $this->note($key, $object, 'Values were removed or put in another order. That cannot be done to a type in use, so change it by hand.');
                    break;
                }
                $sql = [];
                foreach ($def['labels'] as $at => $label) {
                    if (! in_array($label, $old['labels'], true)) {
                        $sql[] = "alter type {$name} add value if not exists ".Dump::text($label).($at === 0 ? ' before '.Dump::text($old['labels'][0]) : ' after '.Dump::text($def['labels'][$at - 1]));
                    }
                }
                $this->add($key, $object, 'alter', "Add values to {$word} {$plain}", $part(32, ...$sql));
                break;

            case 'type':
                if ($s !== null && $t !== null) {
                    $this->note($key, $object, 'Changing this kind of type is not merged. Change it by hand.');
                    break;
                }
                $simple($part(33, $def['sql'] ?? ''), $part(71, 'drop '.($object['aside']['domain'] ? 'domain' : 'type')." {$name}"));
                break;

            case 'sequence':
                if ($s !== null && $t !== null) {
                    $this->note($key, $object, 'The number it starts with differs. Change it by hand.');
                    break;
                }
                $simple($part(34, "create sequence {$name} start with ".($def['start'] ?? 1)), $part(72, "drop sequence {$name}"));
                break;

            case 'table':
                $this->table($key, $object, $s, $t, $name, $plain, $part);
                break;

            case 'column':
                $this->column($key, $object, $s, $t, $table, $id, $plain, $part);
                break;

            case 'constraint':
                $word = ($def['type'] ?? $old['type']) === 'f' ? 'link' : 'rule';
                $create = $s === null ? [] : $part($def['type'] === 'f' ? 46 : 44, "alter table {$table} add constraint ".Dump::id($s['aside']['name'] ?? $s['name'])." {$def['sql']}");
                $drop = $t === null ? [] : $part($old['type'] === 'f' ? 16 : 17, "alter table {$table} drop constraint ".Dump::id($t['aside']['name'] ?? $t['name']));
                $title = $object['name'] === 'primary key' ? "primary key of {$object['schema']}.{$object['table']}" : "{$word} {$plain}";
                $t === null ? $this->add($key, $object, 'create', "Add {$title}", $create) : ($s === null ? $this->add($key, $object, 'drop', "Remove {$title}", $drop) : $this->add($key, $object, 'alter', "Change {$title}", [...$drop, ...$create]));
                break;

            case 'index':
                $simple($s === null ? [] : $part(45, $def['sql']), $part(15, "drop index {$name}"));
                break;

            case 'view':
                $what = ($t ?? $s)['def']['materialized'] ? 'materialized view' : 'view';
                $create = $s === null ? [] : $part(52, ($def['materialized'] ? 'create materialized view' : 'create or replace view')." {$name}".(empty($def['options']) ? '' : ' with ('.implode(', ', $def['options']).')')." as {$def['sql']}", ...(($def['comment'] ?? null) !== ($old['comment'] ?? null) ? ["comment on view {$name} is ".($def['comment'] === null ? 'null' : Dump::text($def['comment']))] : []));
                $again = $s !== null && $t !== null && ($def['materialized'] || $old['materialized']);
                $simple($again ? [...$create, ...$this->grant($this->source[Snapshot::key('grant', $object['schema'], $object['name'])] ?? null, $name)] : $create, [[14, -$order, "drop {$what} {$name}"]], $again);
                break;

            case 'function':
                $needs = $s !== null && $this->needsTables($s);
                $sql = $s === null ? [] : [$def['sql'], "revoke execute on function {$s['aside']['name']} from public, anon, authenticated", ...($def['callers'] === [] ? [] : ["grant execute on function {$s['aside']['name']} to ".implode(', ', $def['callers'])])];
                // One that is gone goes last, when no default, rule or policy calls it any more. One that names a table which goes has to go before it.
                $simple($part($needs ? 50 : 35, ...$sql), $t === null ? [] : $part($s !== null || $this->names($t, $this->dropped, $this->target) ? 18 : 70, "drop routine {$t['aside']['name']}"), $s !== null && $t !== null && $s['aside']['shape'] != $t['aside']['shape']);
                break;

            case 'trigger':
                $simple($s === null ? [] : $part(54, ...self::statements($def['sql'])), $part(13, "drop trigger {$id} on {$table}"));
                break;

            case 'policy':
                $simple($s === null ? [] : $part(56, $def['sql']), $part(12, "drop policy {$id} on {$table}"));
                break;

            case 'grant':
                // What was made gives its rights with it. What is gone has none.
                if ($s !== null) {
                    $this->add($key, $object, 'alter', "Change permissions on {$plain}", $this->grant($s, $name));
                }
                break;

            case 'publication':
                $s !== null
                    ? $this->add($key, $object, 'create', "Send live updates for {$object['schema']}.{$object['table']}", $part(60, "alter publication supabase_realtime add table {$table}"))
                    : $this->add($key, $object, 'drop', "Stop live updates for {$object['schema']}.{$object['table']}", $part(10, "alter publication supabase_realtime drop table {$table}"));
                break;

            case 'queue':
                $s !== null
                    ? $this->add($key, $object, 'create', "Add queue {$plain}", $part(36, 'select pgmq.create('.Dump::text($object['name']).')'))
                    : $this->add($key, $object, 'drop', "Remove queue {$plain}", $part(11, 'select pgmq.drop_queue('.Dump::text($object['name']).')'), "Every message of the queue {$plain} in {$this->where} is deleted.", true);
                break;

            case 'bucket':
                if ($s === null) {
                    $this->note($key, $object, "A merge never removes a storage bucket, because its files would go with it. Remove it in {$this->where} by hand if you want that.");
                    break;
                }
                $values = [$def['public'] ? 'true' : 'false', $def['limit'] ?? 'null', $def['types'] === null ? 'null' : 'array['.implode(', ', array_map(Dump::text(...), $def['types'])).']::text[]'];
                $t === null
                    ? $this->add($key, $object, 'create', "Add storage bucket {$plain}", $part(62, 'insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('.Dump::text($object['name']).', '.Dump::text($def['name']).', '.implode(', ', $values).')'))
                    : $this->add($key, $object, 'alter', "Change storage bucket {$plain}", $part(62, "update storage.buckets set public = {$values[0]}, file_size_limit = {$values[1]}, allowed_mime_types = {$values[2]} where id = ".Dump::text($object['name'])),
                        $def['public'] && ! $old['public'] ? "Everyone with a link can read the files of bucket {$plain}." : null);
                break;
        }
    }

    /** @return list<string> */
    private static function statements(string $sql): array
    {
        return array_map(fn ($text) => trim($text), \Socket\Core\Sql\Lexer::statements($sql));
    }

    /** @return list<array> the rights of the two roles on a table or a view, whatever they were before */
    private function grant(?array $grant, string $name): array
    {
        $sql = ["revoke all on {$name} from anon, authenticated"];
        foreach ($grant['def']['roles'] ?? [] as $role => $rights) {
            $rights === [] || $sql[] = 'grant '.implode(', ', $rights)." on {$name} to {$role}";
        }
        foreach ($grant['def']['columns'] ?? [] as $role => $rights) {
            foreach ($rights as $right => $columns) {
                $sql[] = "grant {$right} (".implode(', ', array_map(Dump::id(...), $columns)).") on {$name} to {$role}";
            }
        }

        return self::part(58, 0, ...$sql);
    }

    /** Whether a function takes or gives rows of a table that this merge makes */
    private function needsTables(array $function): bool
    {
        return $this->names($function, $this->created, $this->source) || preg_match('/\bbegin\s+atomic\b/i', $function['def']['sql']);
    }

    /** Whether one of these tables stands in what a function takes or gives */
    private function names(array $function, array $tables, array $objects): bool
    {
        $said = strtolower(Json::encode($function['aside']['shape'])." {$function['name']}");
        foreach ($tables as $key => $_) {
            if (str_contains($said, strtolower($objects[$key]['name']))) {
                return true;
            }
        }

        return false;
    }

    /** @return list<array> what belongs to a table, in the order it was made */
    private static function of(array $objects, array $table, string $kind): array
    {
        $found = array_filter($objects, fn ($object) => $object['kind'] === $kind && $object['schema'] === $table['schema'] && $object['table'] === $table['name']);
        usort($found, fn ($a, $b) => $a['order'] <=> $b['order']);

        return $found;
    }

    private function table(string $key, array $object, ?array $s, ?array $t, string $name, string $plain, \Closure $part): void
    {
        $comment = fn () => "comment on table {$name} is ".($s['def']['comment'] === null ? 'null' : Dump::text($s['def']['comment']));
        if ($s !== null && $t !== null) {
            if (($s['def']['within'] ?? null) !== ($t['def']['within'] ?? null) || ($s['def']['parted'] ?? null) !== ($t['def']['parted'] ?? null)) {
                $this->note($key, $object, 'The way this table is split into parts differs. Change it by hand.');
            }
            if ($s['def']['comment'] === $t['def']['comment']) {
                return;
            }
            $this->add($key, $object, 'alter', "Change table {$plain}", $part(42, $comment()));

            return;
        }
        if ($s === null) {
            // Its links go first, so that tables which point at each other can all go
            $links = array_map(fn ($link) => [16, 0, "alter table {$name} drop constraint ".Dump::id($link['name'])], array_filter(self::of($this->target, $object, 'constraint'), fn ($rule) => $rule['def']['type'] === 'f'));
            $this->add($key, $object, 'drop', "Remove table {$plain}", [...$links, [19, -$object['order'], "drop table {$name}"]], "Every row of {$plain} in {$this->where} is deleted.", true);

            return;
        }
        $columns = self::of($this->source, $object, 'column');
        $sql = ["create table {$name} (\n".implode(",\n", array_map(fn ($column) => "  {$column['aside']['clause']}", $columns))."\n)".(isset($s['def']['parted']) ? " partition by {$s['def']['parted']}" : ''), "alter table {$name} enable row level security"];
        if (isset($s['def']['within'])) {
            $sql[0] = "create table {$name} partition of ".Dump::name($s['def']['within'][0], $s['def']['within'][1])." {$s['def']['within'][2]}".(isset($s['def']['parted']) ? " partition by {$s['def']['parted']}" : '');
        }
        $s['def']['comment'] === null || $sql[] = $comment();
        foreach ($columns as $column) {
            $column['def']['comment'] === null || $sql[] = "comment on column {$name}.".Dump::id($column['name']).' is '.Dump::text($column['def']['comment']);
        }
        $this->add($key, $object, 'create', "Add table {$plain}", $part(40, ...$sql));
    }

    private function column(string $key, array $object, ?array $s, ?array $t, string $table, string $id, string $plain, \Closure $part): void
    {
        $comment = fn () => "comment on column {$table}.{$id} is ".($s['def']['comment'] === null ? 'null' : Dump::text($s['def']['comment']));
        if ($t === null) {
            $this->add($key, $object, 'create', "Add column {$plain}", $part(41, "alter table {$table} add column {$s['aside']['clause']}", ...($s['def']['comment'] === null ? [] : [$comment()])));

            return;
        }
        if ($s === null) {
            $this->add($key, $object, 'drop', "Remove column {$plain}", $part(18, "alter table {$table} drop column {$id}"), "Every value stored in {$plain} in {$this->where} is deleted.", true);

            return;
        }
        [$from, $to] = [$t['def'], $s['def']];
        if ($from['generated'] !== $to['generated']) {
            $this->note($key, $object, 'The formula of a calculated column differs. It can only be changed by removing the column and adding it again, so do it by hand.');

            return;
        }
        $sql = [];
        $alter = "alter table {$table} alter column {$id}";
        $typed = $from['type'] !== $to['type'];
        $default = $from['default'] !== $to['default'];
        if ($from['identity'] !== null && $to['identity'] === null) {
            $sql[] = "{$alter} drop identity";
        }
        if ($from['default'] !== null && ($typed || ($default && $to['default'] === null))) {
            $sql[] = "{$alter} drop default";
        }
        if ($typed) {
            $sql[] = "{$alter} type {$to['type']} using {$id}::{$to['type']}";
        }
        if ($to['default'] !== null && ($typed || $default)) {
            $sql[] = "{$alter} set default {$to['default']}";
        }
        if ($from['nullable'] !== $to['nullable'] && ($to['identity'] === null || $from['identity'] !== null || ! $to['nullable'])) {
            $sql[] = "{$alter} ".($to['nullable'] ? 'drop' : 'set').' not null';
        }
        if ($to['identity'] !== null && $from['identity'] !== $to['identity']) {
            $sql[] = $from['identity'] === null ? "{$alter} add generated {$to['identity']} as identity" : "{$alter} set generated {$to['identity']}";
        }
        if ($from['comment'] !== $to['comment']) {
            $sql[] = $comment();
        }
        $risky = $typed && ! self::isWider($from['type'], $to['type']);
        $this->add($key, $object, 'alter', $typed ? "Change the type of {$plain} from {$from['type']} to {$to['type']}" : "Change column {$plain}", $part(41, ...$sql),
            $risky ? "Values in {$plain} in {$this->where} are converted from {$from['type']} to {$to['type']}. Values that do not fit are cut or the merge stops." : null, $risky);
    }

    public static function isWider(string $from, string $to): bool
    {
        $sized = '/^(character varying|varchar|character|char)\((\d+)\)$/';
        if (preg_match($sized, $from, $a)) {
            if (in_array($to, ['text', 'character varying', 'varchar'], true)) {
                return true;
            }

            return preg_match($sized, $to, $b) && $a[1] === $b[1] && str_contains($a[1], 'var') && (int) $b[2] >= (int) $a[2];
        }

        return in_array($to, self::WIDER[$from] ?? [], true);
    }

    private function order(): void
    {
        $all = [];
        foreach ($this->drafts as $index => $draft) {
            foreach ($draft['parts'] as $place => [$phase, $order, $sql]) {
                $all[] = [$phase, $order, $index, $place, $sql];
            }
            $parts = $draft['parts'];
            usort($parts, fn ($a, $b) => $a[0] <=> $b[0]);
            $this->steps[] = ['sql' => array_column($parts, 2), 'phase' => $parts[0][0]] + $draft['step'];
        }
        usort($this->steps, fn ($a, $b) => [$a['phase'], $a['key']] <=> [$b['phase'], $b['key']]);
        $this->steps = array_map(fn ($step) => array_diff_key($step, ['phase' => 1]), $this->steps);
        sort($all);
        $this->sql = $all === [] ? '' : implode(";\n\n", ['set check_function_bodies = false', ...array_column($all, 4)]).";\n";
    }

    public function show(): array
    {
        return ['steps' => $this->steps, 'conflicts' => $this->conflicts, 'notes' => $this->notes, 'sql' => $this->sql, 'hash' => $this->hash];
    }
}
