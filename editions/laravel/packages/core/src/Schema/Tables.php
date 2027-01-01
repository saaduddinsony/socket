<?php

namespace Socket\Core\Schema;

use Socket\Core\Sql\Types;

/** A project's own schemas and tables in the words of Supabase's pg-meta, which tools know how to read */
final class Tables
{
    public function __construct(private Catalog $catalog) {}

    /** @return array{schemas:list<array>,tables:list<array>} never what Socket keeps for itself */
    public function context(): array
    {
        $own = $this->catalog->ownSchemas();

        return [
            'schemas' => array_map(fn ($name) => ['name' => $name, 'owner' => 'postgres', 'comment' => $this->catalog->comments[$name] ?? null], $own),
            'tables' => array_values(array_map($this->show(...), array_filter($this->catalog->tables, fn ($table) => $table['kind'] === 'table' && in_array($table['schema'], $own, true)))),
        ];
    }

    private function show(array $table): array
    {
        $at = ['schema' => $table['schema'], 'table_name' => $table['name']];
        $alone = array_column(array_filter($table['unique'], fn ($one) => count($one['columns']) === 1), 'columns');
        $place = 0;
        $columns = [];
        foreach (Catalog::visible($table) as $column) {
            $place++;
            $element = Types::element($column['type']);
            $columns[] = [
                'id' => "{$table['oid']}.{$place}", 'table_id' => $table['oid'], 'schema' => $table['schema'], 'table' => $table['name'], 'name' => $column['name'], 'ordinal_position' => $place,
                'data_type' => $element === null ? Types::base($column['type']) : 'ARRAY', 'format' => $element === null ? Types::short($column['type']) : '_'.Types::short($element),
                'is_nullable' => $column['nullable'], 'is_identity' => $column['identity'] !== null, 'identity_generation' => $column['identity'] === null ? null : strtoupper($column['identity']),
                'is_generated' => $column['generated'] !== null, 'is_updatable' => $column['generated'] === null, 'is_unique' => in_array([$column['name']], $alone, true),
                'default_value' => $column['default'], 'enums' => $this->catalog->enumOf($column['type']) ?? [], 'comment' => $column['comment'] ?? null,
            ];
        }

        return [
            'id' => $table['oid'], 'schema' => $table['schema'], 'name' => $table['name'], 'rls_enabled' => true, // also where nobody wrote it: without a policy nobody gets a row
            'comment' => $table['comment'],
            'primary_keys' => array_map(fn ($name) => $at + ['name' => $name, 'table_id' => $table['oid']], $table['pk']),
            'relationships' => $this->relations($table), 'columns' => $columns,
        ];
    }

    /** Both ways: what this table points at, and what points at it @return list<array> */
    private function relations(array $table): array
    {
        $found = [];
        $mine = "{$table['schema']}.{$table['name']}";
        foreach ($this->catalog->tables as $key => $other) {
            foreach ($other['fks'] as $one) {
                $to = implode('.', $one['ref']);
                // A table of Socket's that points here is nobody's business
                if (($key !== $mine && $to !== $mine) || Catalog::isReserved($other['schema'])) {
                    continue;
                }
                foreach ($one['columns'] as $at => $column) {
                    $found[] = ['constraint_name' => $one['name'], 'source_schema' => $other['schema'], 'source_table_name' => $other['name'], 'source_column_name' => $column, 'target_table_schema' => $one['ref'][0], 'target_table_name' => $one['ref'][1], 'target_column_name' => $one['refcols'][$at] ?? null];
                }
            }
        }

        return $found;
    }
}
