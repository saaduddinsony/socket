<?php

namespace Socket\Core\Sql;

use Socket\Core\Support\Json;

/**
 * The few system tables that scripts ask before they change something, answered from the
 * catalog: does this column exist, is this table announced already, is this policy there.
 */
final class Mirror
{
    public function __construct(private Compiler $c) {}

    /** @return array{0:string,1:array<string,string>} */
    public function table(string $name): array
    {
        $catalog = $this->c->catalog;
        $rows = [];
        switch ($name) {
            case 'tables':
            case 'pg_tables':
                foreach ($catalog->tables as $table) {
                    if ($name === 'pg_tables' && $table['kind'] === 'view') {
                        continue;
                    }
                    $rows[] = $name === 'tables'
                        ? ['table_schema' => $table['schema'], 'table_name' => $table['name'], 'table_type' => $table['kind'] === 'view' ? 'VIEW' : 'BASE TABLE']
                        : ['schemaname' => $table['schema'], 'tablename' => $table['name']];
                }

                return $this->rows($rows, $name === 'tables' ? ['table_schema', 'table_name', 'table_type'] : ['schemaname', 'tablename']);
            case 'columns':
                foreach ($catalog->tables as $table) {
                    foreach ($table['columns'] as $column) {
                        $rows[] = [
                            'table_schema' => $table['schema'], 'table_name' => $table['name'], 'column_name' => $column['name'],
                            'data_type' => Types::base($column['type']), 'is_nullable' => $column['nullable'] ? 'YES' : 'NO', 'column_default' => $column['default'],
                        ];
                    }
                }

                return $this->rows($rows, ['table_schema', 'table_name', 'column_name', 'data_type', 'is_nullable', 'column_default']);
            case 'schemata':
            case 'pg_namespace':
                $key = $name === 'schemata' ? 'schema_name' : 'nspname';

                return $this->rows(array_map(fn ($schema) => [$key => $schema], $catalog->schemas), [$key]);
            case 'pg_publication':
                return $this->rows([['pubname' => 'supabase_realtime']], ['pubname']);
            case 'pg_publication_tables':
                foreach ($catalog->publication as $table) {
                    [$schema, $table] = explode('.', $table, 2);
                    $rows[] = ['pubname' => 'supabase_realtime', 'schemaname' => $schema, 'tablename' => $table];
                }

                return $this->rows($rows, ['pubname', 'schemaname', 'tablename']);
            case 'pg_policies':
                foreach ($catalog->policies as $key => $policies) {
                    [$schema, $table] = explode('.', $key, 2);
                    foreach ($policies as $policy) {
                        $rows[] = ['schemaname' => $schema, 'tablename' => $table, 'policyname' => $policy['name'], 'cmd' => strtoupper($policy['action'])];
                    }
                }

                return $this->rows($rows, ['schemaname', 'tablename', 'policyname', 'cmd']);
            case 'pg_extension':
                return $this->rows(array_map(fn ($extension) => ['extname' => $extension], array_keys($catalog->extensions)), ['extname']);
            case 'pg_type':
                foreach (array_keys($catalog->enums) as $key) {
                    $rows[] = ['typname' => explode('.', $key, 2)[1]];
                }

                return $this->rows($rows, ['typname']);
            case 'pg_roles':
                return $this->rows(array_map(fn ($role) => ['rolname' => $role], ['anon', 'authenticated', 'service_role', 'postgres']), ['rolname']);
        }
        throw SqlError::unsupported("Reading {$name}");
    }

    /** @return array{0:string,1:array<string,string>} */
    private function rows(array $rows, array $columns): array
    {
        $types = array_fill_keys($columns, 'text');
        if ($rows === []) {
            return ['select '.implode(', ', array_map(fn ($column) => "null as \"{$column}\"", $columns)).' from dual where 1 = 0', $types];
        }
        $sql = [];
        foreach ($rows as $row) {
            $sql[] = 'select '.implode(', ', array_map(fn ($column) => ($row[$column] === null ? 'null' : $this->c->binds->add($row[$column]))." as \"{$column}\"", $columns));
        }

        return [implode(' union all ', $sql), $types];
    }
}
