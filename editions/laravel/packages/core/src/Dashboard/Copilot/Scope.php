<?php

namespace Socket\Core\Dashboard\Copilot;

use Socket\Core\Fail;
use Socket\Core\Engine\Veil;
use Socket\Core\Schema\Catalog;

/**
 * Which tables Project Copilot may read rows of, and which columns are kept from it: those that have
 * the name of a secret, those that an administrator put on the list, and those that the database works
 * out from one of these.
 */
final class Scope
{
    /** Tables of Socket's own that hold no secrets but in columns that are kept. All others are closed */
    private const OPEN = ['auth.users', 'auth.identities', 'storage.buckets', 'storage.objects', 'ai.agents', 'ai.knowledge_bases', 'ai.sources', 'ai.workflows'];

    /** @param list<array{schema:string,table:string,column:string}> $list what an administrator keeps from Copilot */
    public function __construct(private Catalog $catalog, private array $list) {}

    public static function no(string $message): never
    {
        throw new Fail(400, 'refused', $message);
    }

    /** @return array<string,array> the tables that may be read, by their names */
    public function tables(): array
    {
        return array_filter($this->catalog->tables, fn ($table, $key) => $table['kind'] === 'table' && (in_array($key, self::OPEN, true) || (! Catalog::isReserved($table['schema']) && $table['schema'][0] !== '_')), ARRAY_FILTER_USE_BOTH);
    }

    /** @return array<string,'name'|'list'|'same'> column => why it is kept */
    public function kept(array $table): array
    {
        $kept = [];
        foreach ($table['columns'] as $name => $column) {
            if (Safe::isSecret($name) || in_array($name, Veil::of($table), true)) {
                $kept[$name] = 'name';
            } elseif (in_array(['schema' => $table['schema'], 'table' => $table['name'], 'column' => $name], $this->list, true)) {
                $kept[$name] = 'list';
            }
        }
        do {
            $before = count($kept);
            foreach ($table['columns'] as $name => $column) {
                if (isset($kept[$name]) || ! is_string($column['generated'] ?? null)) {
                    continue;
                }
                if (Definition::names($column['generated'], array_keys($kept))) {
                    $kept[$name] = 'same';
                }
            }
        } while (count($kept) > $before);

        return $kept;
    }

    /** @return list<string> the names of all columns that are kept, for definitions that can reach any table */
    public function names(): array
    {
        return array_values(array_unique(array_merge(array_column($this->list, 'column'), ...array_values(array_map(fn ($table) => array_map(fn ($name) => (string) $name, array_keys($this->kept($table))), $this->catalog->tables)))));
    }

    /** @return list<array{schema:string,table:string,column:string}> what is on the list and not in the database any more */
    public function missing(): array
    {
        return array_values(array_filter($this->list, fn ($one) => ! isset($this->catalog->tables["{$one['schema']}.{$one['table']}"]['columns'][$one['column']])));
    }

    /** For the settings page: every column that could be named, and which of them are kept */
    public function shown(): array
    {
        $tables = $this->tables();
        ksort($tables);

        return ['tables' => array_values(array_map(function ($table) {
            $kept = $this->kept($table);

            return ['schema' => $table['schema'], 'name' => $table['name'], 'columns' => array_map(fn ($name) => ['name' => (string) $name, 'kept' => $kept[$name] ?? null], array_keys($table['columns']))];
        }, $tables)), 'missing' => $this->missing()];
    }

    /** The table of that name, when rows of it may be read now */
    public function table(string $name): array
    {
        if (($gone = $this->missing()) !== []) {
            // Renamed, it would no longer be kept. So nothing is read until somebody has looked.
            self::no('No rows can be read now: '.implode(', ', array_map(fn ($one) => "{$one['schema']}.{$one['table']}.{$one['column']}", $gone)).' is kept from you and is not there any more, so it may have another name. An administrator has to correct the list under Project Settings, Project Copilot. Say so.');
        }
        $key = str_contains($name, '.') ? $name : "public.{$name}";
        $table = $this->tables()[$key] ?? null;
        if ($table === null) {
            $there = $this->catalog->tables[$key] ?? null;
            self::no(match (true) {
                $there === null => "There is no table {$key}. Call list_tables to see the names.",
                $there['kind'] === 'view' => "{$key} is a view, and views are closed to you. Read the tables it is made from.",
                default => "{$key} is closed to you, because it holds secrets or belongs to Socket. Read other tables.",
            });
        }

        return $table;
    }
}
