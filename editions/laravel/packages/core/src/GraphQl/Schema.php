<?php

namespace Socket\Core\GraphQl;

use Socket\Core\Caller;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Sql\Types;

/**
 * The types that GraphQL shows of a project, for one role. The names are those of pg_graphql, so
 * that an app written for Supabase finds what it asks for. What a role has no right to is not there.
 *
 * A type is {kind, name, about, fields | input | values, ...}. A field is {args, type, about, do}: "do" says
 * how the executor answers it. Types of fields are written as in GraphQL itself, such as "[Int!]!".
 */
final class Schema
{
    /** @var array<string,array|\Closure():array> */
    private array $types = [];

    public readonly Catalog $catalog;

    /** @var array<string,string> "schema.table" => the name of its type */
    public array $names = [];

    private bool $inflect;

    private const SCALARS = [
        'Int' => 'A whole number of 32 bits', 'Float' => 'A number with a fraction', 'String' => 'Text', 'Boolean' => 'true or false', 'ID' => 'A globally unique identifier for a given record',
        'BigInt' => 'A whole number of any size, written as a string', 'BigFloat' => 'A number of any precision, written as a string', 'Cursor' => 'An opaque string using for tracking a position in results during pagination',
        'Date' => 'A date without time', 'Datetime' => 'A date and time', 'JSON' => 'A JSON value, written as a string', 'Opaque' => 'Any type that GraphQL has no name for', 'Time' => 'A time without date', 'UUID' => 'A universally unique identifier',
    ];

    /** What each kind of value can be filtered by */
    private const FILTERS = [
        'ID' => ['eq'], 'Boolean' => ['eq', 'is'], 'Opaque' => ['eq', 'is'], 'UUID' => ['eq', 'in', 'is', 'neq'],
        'String' => ['eq', 'gt', 'gte', 'ilike', 'in', 'iregex', 'is', 'like', 'lt', 'lte', 'neq', 'regex', 'startsWith'],
        'Int' => ['eq', 'gt', 'gte', 'in', 'is', 'lt', 'lte', 'neq'], 'Float' => ['eq', 'gt', 'gte', 'in', 'is', 'lt', 'lte', 'neq'], 'BigInt' => ['eq', 'gt', 'gte', 'in', 'is', 'lt', 'lte', 'neq'],
        'BigFloat' => ['eq', 'gt', 'gte', 'in', 'is', 'lt', 'lte', 'neq'], 'Date' => ['eq', 'gt', 'gte', 'in', 'is', 'lt', 'lte', 'neq'], 'Datetime' => ['eq', 'gt', 'gte', 'in', 'is', 'lt', 'lte', 'neq'], 'Time' => ['eq', 'gt', 'gte', 'in', 'is', 'lt', 'lte', 'neq'],
    ];

    /** @param list<string> $schemas */
    public function __construct(private Project $project, private Caller $caller, private array $schemas)
    {
        $this->catalog = $project->catalog();
        $this->inflect = $project->setting('graphql.inflect_names') === true;
        $this->build();
    }

    public function type(string $name): ?array
    {
        $type = $this->types[$name] ?? null;
        if ($type instanceof \Closure) {
            $type = $this->types[$name] = $type() + ['name' => $name, 'about' => null];
        }

        return $type;
    }

    /** @return list<string> */
    public function all(): array
    {
        return array_keys($this->types);
    }

    /** The name inside "[X!]!" */
    public static function bare(string $type): string
    {
        return trim($type, '[]!');
    }

    // ------------------------------------------------------------------ names

    private static function isName(string $name): bool
    {
        return preg_match('/^(?!__)[_A-Za-z][_0-9A-Za-z]*$/D', $name) === 1;
    }

    private function typeName(string $name): string
    {
        return $this->inflect ? str_replace(' ', '', ucwords(str_replace('_', ' ', $name))) : $name;
    }

    private function fieldName(string $name): string
    {
        return $this->inflect ? lcfirst($this->typeName($name)) : $name;
    }

    /** The name of a type where it begins the name of a field */
    private function asField(string $type): string
    {
        return $this->inflect ? lcfirst($type) : $type;
    }

    /** Columns by the names that GraphQL gives them, those that a role may use for something. @return array<string,array> */
    public function columns(array $table, string $right): array
    {
        $only = $this->catalog->grantedColumns("{$table['schema']}.{$table['name']}", $this->caller->role, $right);
        $columns = [];
        foreach ($table['columns'] as $name => $column) {
            $as = $this->fieldName($name);
            if (self::isName($as) && ($only === null || in_array($name, $only, true))) {
                $columns[$as] = $column;
            }
        }

        return $columns;
    }

    private function may(array $table, string $right): bool
    {
        return $this->catalog->grantedColumns("{$table['schema']}.{$table['name']}", $this->caller->role, $right) !== [];
    }

    /** The GraphQL type that holds a type of the database */
    public function scalar(string $type): string
    {
        $element = Types::element($type);
        if ($element !== null) {
            return '['.$this->scalar($element).']';
        }
        $enum = $this->enumName($type);
        if ($enum !== null) {
            return $enum;
        }

        return match (Types::kind($type)) {
            'int' => in_array(Types::base($type), ['bigint', 'oid'], true) ? 'BigInt' : 'Int',
            'num' => in_array(Types::base($type), ['real', 'double precision'], true) ? 'Float' : 'BigFloat',
            'bool' => 'Boolean', 'uuid' => 'UUID', 'json' => 'JSON', 'date' => 'Date', 'time' => 'Time', 'ts', 'tstz' => 'Datetime',
            'text' => in_array(Types::base($type), ['text', 'character varying', 'character', 'bpchar', 'name', 'citext'], true) ? 'String' : 'Opaque',
            default => $this->catalog->enumOf($type) !== null ? 'String' : 'Opaque',
        };
    }

    private function enumName(string $type): ?string
    {
        $values = $this->catalog->enumOf($type);
        if ($values === null || $values === [] || array_filter($values, fn ($value) => ! self::isName($value) || in_array($value, ['true', 'false', 'null'], true)) !== []) {
            return null;
        }
        $name = $this->typeName(str_contains($type, '.') ? substr($type, strrpos($type, '.') + 1) : $type);

        return self::isName($name) ? $name : null;
    }

    // ------------------------------------------------------------------ the types

    private function build(): void
    {
        foreach (self::SCALARS as $name => $about) {
            $this->types[$name] = ['kind' => 'SCALAR', 'name' => $name, 'about' => $about];
        }
        $this->types['FilterIs'] = ['kind' => 'ENUM', 'name' => 'FilterIs', 'about' => null, 'values' => ['NULL', 'NOT_NULL']];
        $this->types['OrderByDirection'] = ['kind' => 'ENUM', 'name' => 'OrderByDirection', 'about' => 'Defines a per-field sorting order', 'values' => ['AscNullsFirst', 'AscNullsLast', 'DescNullsFirst', 'DescNullsLast']];
        $this->types['PageInfo'] = ['kind' => 'OBJECT', 'name' => 'PageInfo', 'about' => null, 'fields' => [
            'endCursor' => ['type' => 'String'], 'hasNextPage' => ['type' => 'Boolean!'], 'hasPreviousPage' => ['type' => 'Boolean!'], 'startCursor' => ['type' => 'String'],
        ]];
        foreach (self::FILTERS as $name => $tests) {
            $this->types["{$name}Filter"] = ['kind' => 'INPUT_OBJECT', 'name' => "{$name}Filter", 'about' => 'Boolean expression comparing fields on type "'.$name.'"', 'input' => $this->tests($name, $tests)];
        }
        foreach (['BigFloat', 'BigInt', 'Boolean', 'Date', 'Datetime', 'Float', 'Int', 'Opaque', 'String', 'Time', 'UUID'] as $name) {
            $this->types["{$name}ListFilter"] = ['kind' => 'INPUT_OBJECT', 'name' => "{$name}ListFilter", 'about' => 'Boolean expression comparing fields on type "'.$name.'List"',
                'input' => ['containedBy' => "[{$name}!]", 'contains' => "[{$name}!]", 'eq' => "[{$name}!]", 'is' => 'FilterIs', 'overlaps' => "[{$name}!]"]];
        }
        $query = ['node' => ['type' => 'Node', 'about' => 'Retrieve a record by its `ID`', 'args' => ['nodeId' => 'ID!'], 'do' => ['node']]];
        $change = [];
        foreach ($this->catalog->tables as $key => $table) {
            $name = $this->typeName($table['name']);
            if (! in_array($table['schema'], $this->schemas, true) || $table['pk'] === [] || ! self::isName($name) || isset($this->types[$name]) || ! $this->may($table, 'select')) {
                continue;
            }
            $this->names[$key] = $name;
            $this->types[$name] = fn () => $this->record($table, $name);
        }
        foreach ($this->names as $key => $name) {
            $table = $this->catalog->tables[$key];
            $field = $this->asField($name);
            $this->types["{$name}Connection"] = ['kind' => 'OBJECT', 'name' => "{$name}Connection", 'about' => null, 'fields' => [
                'edges' => ['type' => "[{$name}Edge!]!"], 'pageInfo' => ['type' => 'PageInfo!'], 'totalCount' => ['type' => 'Int!', 'about' => 'The total number of records matching the `filter` criteria'],
            ]];
            $this->types["{$name}Edge"] = ['kind' => 'OBJECT', 'name' => "{$name}Edge", 'about' => null, 'fields' => ['cursor' => ['type' => 'String!'], 'node' => ['type' => "{$name}!"]]];
            $this->types["{$name}Filter"] = fn () => ['kind' => 'INPUT_OBJECT', 'input' => $this->filter($table, $name)];
            $this->types["{$name}OrderBy"] = fn () => ['kind' => 'INPUT_OBJECT', 'input' => array_map(fn () => 'OrderByDirection', $this->sortable($table))];
            $query["{$field}Collection"] = ['type' => "{$name}Connection", 'about' => "A pagable collection of type `{$name}`", 'args' => $this->paging($name), 'do' => ['rows', $key]];
            if (($table['kind'] ?? 'table') !== 'table') {
                continue;
            }
            if ($this->may($table, 'insert')) {
                $this->types["{$name}InsertInput"] = fn () => ['kind' => 'INPUT_OBJECT', 'input' => $this->writable($table, 'insert')];
                $this->types["{$name}InsertResponse"] = $this->response("{$name}InsertResponse", $name);
                $change["insertInto{$name}Collection"] = ['type' => "{$name}InsertResponse", 'about' => "Adds one or more `{$name}` records to the collection", 'args' => ['objects' => "[{$name}InsertInput!]!"], 'do' => ['insert', $key]];
            }
            if ($this->may($table, 'update')) {
                $this->types["{$name}UpdateInput"] = fn () => ['kind' => 'INPUT_OBJECT', 'input' => $this->writable($table, 'update')];
                $this->types["{$name}UpdateResponse"] = $this->response("{$name}UpdateResponse", $name);
                $change["update{$name}Collection"] = ['type' => "{$name}UpdateResponse!", 'about' => "Updates zero or more records in the `{$name}` collection", 'args' => ['set' => "{$name}UpdateInput!", 'filter' => "{$name}Filter", 'atMost' => 'Int! = 1'], 'do' => ['update', $key]];
            }
            if ($this->catalog->isGranted($key, $this->caller->role, 'delete')) {
                $this->types["{$name}DeleteResponse"] = $this->response("{$name}DeleteResponse", $name);
                $change["deleteFrom{$name}Collection"] = ['type' => "{$name}DeleteResponse!", 'about' => "Deletes zero or more records from the `{$name}` collection", 'args' => ['filter' => "{$name}Filter", 'atMost' => 'Int! = 1'], 'do' => ['delete', $key]];
            }
        }
        foreach ($this->catalog->enums as $key => $values) {
            $name = $this->enumName($key);
            if ($name !== null && in_array(substr($key, 0, strrpos($key, '.')), $this->schemas, true)) {
                $this->types[$name] ??= ['kind' => 'ENUM', 'name' => $name, 'about' => null, 'values' => array_values($values)];
                $this->types["{$name}Filter"] ??= ['kind' => 'INPUT_OBJECT', 'name' => "{$name}Filter", 'about' => null, 'input' => $this->tests($name, ['eq', 'in', 'is', 'neq'])];
            }
        }
        foreach ($this->catalog->functions as $key => $overloads) {
            $function = $overloads[0];
            $field = count($overloads) === 1 && in_array($function['schema'], $this->schemas, true) ? $this->call($function) : null;
            if ($field === null) {
                continue;
            }
            $name = $this->fieldName($function['name']);
            if (in_array($function['volatile'] ?? 'volatile', ['stable', 'immutable'], true)) {
                $query[$name] ??= $field + ['do' => ['call', $key]];
            } else {
                $change[$name] ??= $field + ['do' => ['call', $key]];
            }
        }
        ksort($query);
        ksort($change);
        $this->types['Node'] = ['kind' => 'INTERFACE', 'name' => 'Node', 'about' => null, 'fields' => ['nodeId' => ['type' => 'ID!', 'about' => 'Retrieves a record by `ID`']], 'possible' => array_values($this->names)];
        $this->types['Query'] = ['kind' => 'OBJECT', 'name' => 'Query', 'about' => 'The root type for querying data', 'fields' => $query];
        if ($change !== []) {
            $this->types['Mutation'] = ['kind' => 'OBJECT', 'name' => 'Mutation', 'about' => 'The root type for creating and mutating data', 'fields' => $change];
        }
        ksort($this->types);
    }

    /** @return array<string,string> */
    private function tests(string $name, array $tests): array
    {
        $input = [];
        foreach ($tests as $test) {
            $input[$test] = ['is' => 'FilterIs', 'in' => "[{$name}!]"][$test] ?? $name;
        }

        return $input;
    }

    private function paging(string $name): array
    {
        return ['first' => 'Int', 'last' => 'Int', 'before' => 'Cursor', 'after' => 'Cursor', 'offset' => 'Int', 'filter' => "{$name}Filter", 'orderBy' => "[{$name}OrderBy!]"];
    }

    private function response(string $name, string $of): array
    {
        return ['kind' => 'OBJECT', 'name' => $name, 'about' => null, 'fields' => [
            'affectedCount' => ['type' => 'Int!', 'about' => 'Count of the records impacted by the mutation'], 'records' => ['type' => "[{$of}!]!", 'about' => 'Array of records impacted by the mutation'],
        ]];
    }

    private function filter(array $table, string $name): array
    {
        $input = [];
        foreach ($this->columns($table, 'select') as $as => $column) {
            $scalar = $this->scalar($column['type']);
            $bare = self::bare($scalar);
            $filter = $bare.($scalar === $bare ? '' : 'List').'Filter';
            if ($bare !== 'JSON' && isset($this->types[$filter])) {
                $input[$as] = $filter;
            }
        }

        return ['nodeId' => 'IDFilter'] + ['and' => "[{$name}Filter!]", 'or' => "[{$name}Filter!]", 'not' => "{$name}Filter"] + $input;
    }

    /** @return array<string,array> the columns that rows can be put in order by */
    public function sortable(array $table): array
    {
        return array_filter($this->columns($table, 'select'), fn ($column) => ! in_array(Types::kind($column['type']), ['json', 'array', 'bytes', 'vector', 'other'], true) || $this->catalog->enumOf($column['type']) !== null && Types::element($column['type']) === null);
    }

    /** @return array<string,string> */
    private function writable(array $table, string $right): array
    {
        $input = [];
        foreach ($this->columns($table, $right) as $as => $column) {
            if ($column['generated'] === null && $column['identity'] !== 'always') {
                $input[$as] = $this->scalar($column['type']);
            }
        }

        return $input;
    }

    private function record(array $table, string $name): array
    {
        $fields = ['nodeId' => ['type' => 'ID!', 'about' => 'Globally Unique Record Identifier', 'do' => ['id']]];
        foreach ($this->columns($table, 'select') as $as => $column) {
            $fields[$as] = ['type' => $this->scalar($column['type']).($column['nullable'] ? '' : '!'), 'about' => $this->said($column['comment'] ?? null), 'do' => ['column', $column['name']]];
        }
        foreach ($this->relations($table) as $as => $relation) {
            $of = $relation['name'];
            $fields[$as] ??= $relation['many']
                ? ['type' => "{$of}Connection", 'args' => $this->paging($of), 'do' => ['many', $relation]]
                : ['type' => $of, 'do' => ['one', $relation]];
        }

        return ['kind' => 'OBJECT', 'about' => $this->said($table['comment'] ?? null), 'fields' => $fields, 'interfaces' => ['Node'], 'table' => "{$table['schema']}.{$table['name']}"];
    }

    /** A comment, without the instructions for pg_graphql that may stand in it */
    private function said(?string $comment): ?string
    {
        $text = trim(preg_replace('/@graphql\(\{.*?\}\)/s', '', $comment ?? ''));

        return $text === '' ? null : $text;
    }

    /** Related tables by the names of their fields, with the relation as Rest\Reader wants it. @return array<string,array> */
    private function relations(array $table): array
    {
        $own = "{$table['schema']}.{$table['name']}";
        $found = [];
        $add = function (string $name, string $longer, array $relation) use (&$found): void {
            foreach ([$name, $longer] as $as) {
                if (self::isName($as) && ! isset($found[$as])) {
                    $found[$as] = $relation;

                    return;
                }
            }
        };
        foreach ($table['fks'] as $fk) {
            $to = implode('.', $fk['ref']);
            if (isset($this->names[$to])) {
                $column = count($fk['columns']) === 1 ? preg_replace('/(_id|Id)$/D', '', $fk['columns'][0]) : null;
                $name = $column !== null && $column !== $fk['columns'][0] && $column !== '' ? $this->fieldName($column) : $this->asField($this->names[$to]);
                $add($name, $name.'By'.ucfirst(implode('And', $fk['columns'])), ['name' => $this->names[$to], 'many' => false, 'target' => $this->catalog->tables[$to], 'on' => array_map(null, $fk['columns'], $fk['refcols']), 'through' => null]);
            }
        }
        foreach ($this->catalog->incoming($own) as ['from' => $from, 'fk' => $fk]) {
            $key = "{$from['schema']}.{$from['name']}";
            if (! isset($this->names[$key])) {
                continue;
            }
            $unique = array_filter([$from['pk'], ...array_column($from['unique'], 'columns')], fn ($columns) => $columns !== [] && array_diff($columns, $fk['columns']) === []) !== [];
            $name = $this->asField($this->names[$key]);
            $add($name.($unique ? '' : 'Collection'), $name.($unique ? '' : 'Collection').'By'.ucfirst(implode('And', $fk['columns'])),
                ['name' => $this->names[$key], 'many' => ! $unique, 'target' => $from, 'on' => array_map(null, $fk['refcols'], $fk['columns']), 'through' => null]);
        }

        return $found;
    }

    /** A function as a field, or null where GraphQL has no way to show it */
    private function call(array $function): ?array
    {
        if (array_intersect(['public', $this->caller->role], $function['grants'] ?? ['public']) === [] && ! $this->caller->isService()
            || ! self::isName($this->fieldName($function['name'])) || ($function['off'] ?? null) !== null || in_array($function['returns'], ['trigger', 'event_trigger', 'void', 'record'], true) || $function['table'] !== null) {
            return null;
        }
        $args = [];
        foreach ($function['args'] as $arg) {
            if ($arg['mode'] !== 'in' || $arg['name'] === null || ! self::isName($arg['name'])) {
                return null;
            }
            $args[$this->fieldName($arg['name'])] = $this->scalar($arg['type']).($arg['default'] === null ? '!' : '');
        }
        $row = $this->catalog->rowOf($function['returns']);
        $key = $row === null ? null : "{$row['schema']}.{$row['name']}";
        if ($row !== null) {
            if (! isset($this->names[$key])) {
                return null;
            }
            $name = $this->names[$key];

            return ['type' => $function['setof'] ? "{$name}Connection" : $name, 'args' => $args + ($function['setof'] ? $this->paging($name) : [])];
        }

        return $function['setof'] ? null : ['type' => $this->scalar($function['returns']), 'args' => $args];
    }
}
