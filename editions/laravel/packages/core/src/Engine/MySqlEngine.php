<?php

namespace Socket\Core\Engine;

use Socket\Core\Caller;
use Socket\Core\Data\Rows;
use Socket\Core\Data\Script;
use Socket\Core\Db\Db;
use Socket\Core\Project;
use Socket\Core\Schema\Applier;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\Compiler;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\Parser;
use Socket\Core\Sql\Scope;
use Socket\Core\Sql\SqlError;

final class MySqlEngine implements Engine
{
    public function __construct(private Project $project) {}

    private function rows(Caller $caller): Rows
    {
        return new Rows($this->project, $caller);
    }

    public function cells(Caller $caller, string $sql, array $names): array
    {
        $compiler = $this->rows($caller)->compiler();
        $compiler->rowNumbers = true;
        $query = $compiler->select(Parser::statement($sql));
        [$text, $params] = $compiler->binds->finish($query['sql']);
        $answer = [];
        foreach ($this->project->db->all($text, $params) as $row) {
            $cells = [];
            foreach ($row as $name => $value) {
                $cells[$name] = Values::toJson($value, $query['cols'][$name]);
            }
            $answer[] = $cells;
        }

        return $answer;
    }

    public function sees(Caller $caller, array $table, string $record): bool
    {
        $row = [];
        foreach ((array) json_decode($record, true, 512, JSON_BIGINT_AS_STRING) as $name => $value) {
            $type = $table['columns'][$name]['type'] ?? null;
            $type === null || $row[$name] = Values::fromJson($value, $type, $this->project->catalog()->enumOf($type));
        }

        return $this->rows($caller)->maySee($table, $row);
    }

    public function run(Caller $caller, string $sql): array
    {
        $rows = $this->rows($caller);
        $result = (new Script($rows))->run(Parser::statement(Lexer::statements($sql)[0] ?? throw new SqlError('An empty statement')));
        $result['rows'] = array_map(function (array $row) use ($result) {
            foreach ($row as $name => $value) {
                $row[$name] = Values::toPhp($value, $result['cols'][$name]);
            }

            return $row;
        }, $result['rows']);

        return $result;
    }

    public function insert(Caller $caller, array $table, array $rows, array $columns, ?array $conflict, bool $defaults, bool $keys = true): array
    {
        $catalog = $this->project->catalog();
        $types = [];
        foreach ($columns as $name) {
            $type = $table['columns'][$name]['type'];
            $types[$name] = [$type, $catalog->enumOf($type)];
        }
        $ready = [];
        foreach ($rows as $row) {
            $values = [];
            foreach ($types as $name => [$type, $enum]) {
                if (array_key_exists($name, $row)) {
                    $values[$name] = Values::fromJson($row[$name], $type, $enum);
                } elseif (! $defaults) {
                    $values[$name] = null;
                }
            }
            $ready[] = $values;
        }
        $how = $conflict === null ? null : ['columns' => $conflict['columns'], 'set' => $conflict['update'] ? 'all' : null, 'given' => $columns];
        $done = $this->rows($caller)->insert($table, $ready, $how, shown: $keys);

        return array_values(array_column(array_filter($done, fn ($item) => $item['did'] !== 'skip'), 'key'));
    }

    /** @return ?\Closure(Compiler,Scope,string):?string */
    private function where(string $where): ?\Closure
    {
        if ($where === '') {
            return null;
        }
        $node = Parser::expression($where);

        return function (Compiler $compiler, Scope $scope) use ($node) {
            $compiler->rowNumbers = true;

            return $compiler->condition($node, $scope);
        };
    }

    public function update(Caller $caller, array $table, string $where, array $values, bool $keys = true): array
    {
        $catalog = $this->project->catalog();
        $set = [];
        foreach ($values as $name => $value) {
            $type = $table['columns'][$name]['type'];
            $set[$name] = Values::fromJson($value, $type, $catalog->enumOf($type));
        }

        return $this->rows($caller)->update($table, $this->where($where), $set, shown: $keys || $where !== '');
    }

    public function delete(Caller $caller, array $table, string $where, ?\Closure $first = null): int
    {
        return count($this->rows($caller)->delete($table, $this->where($where), $first, shown: $first !== null || $where !== ''));
    }

    public function byKeys(array $table, array $keys, string $alias): string
    {
        $names = Catalog::key($table);
        $text = fn (mixed $value) => is_int($value) ? (string) $value : Literal::text((string) $value);
        if (count($names) === 1) {
            return $alias.'.'.Db::quote($names[0]).' in ('.implode(', ', array_map(fn ($key) => $text($key[$names[0]]), $keys)).')';
        }

        return '('.implode(' or ', array_map(fn ($key) => '('.implode(' and ', array_map(fn ($name) => $alias.'.'.Db::quote($name).' = '.$text($key[$name]), $names)).')', $keys)).')';
    }

    public function transaction(callable $work, bool $readonly = false): mixed
    {
        $db = $this->project->db;
        if (! $readonly || $db->reading) {
            return $db->transaction($work);
        }
        if (! $db->inTransaction()) {
            $db->run('set transaction read only');
        }
        $db->reading = true;
        try {
            return $db->transaction($work);
        } finally {
            $db->reading = false;
        }
    }

    public function look(string $sql, array $only, int $most = 1000): array
    {
        $db = $this->project->db;
        // It is read whole, before the number of rows is held down
        $this->project->catalog();
        [$was, $db->veiled, $db->only] = [$db->veiled, true, $only];
        $limit = $db->maria ? 'max_statement_time' : 'max_execution_time';
        $before = $db->value("select @@session.{$limit}");
        $db->raw("set session {$limit} = ".($db->maria ? 30 : 30_000).", sql_select_limit = {$most}");
        try {
            $done = $this->transaction(fn () => $this->script($sql), true);
        } finally {
            [$db->veiled, $db->only] = [$was, null];
            $db->raw("set session {$limit} = ".(float) $before.', sql_select_limit = default');
        }
        $result = $done['results'][0] ?? ['rows' => [], 'cols' => []];

        return ['rows' => $result['rows'] ?? [], 'cols' => $result['cols'] ?? []];
    }

    public function script(string $sql, bool $dry = false): array
    {
        return (new Applier($this->project))->script($sql, $dry);
    }

    public function load(array $table, array $rows, bool $skip): int
    {
        $done = (new Rows($this->project, Caller::service(), false))->insert($table, $rows, $skip ? ['columns' => null, 'set' => null] : null, true);

        return count(array_filter($done, fn ($item) => $item['did'] === 'insert'));
    }

    public function build(string $sql, bool $dry, \Closure $rows): void
    {
        $nodes = array_map(Parser::statement(...), Lexer::statements($sql));
        if (! $dry) {
            $nodes[] = fn (Applier $applier) => $applier->withoutForeignKeys($rows);
        }
        (new Applier($this->project))->nodes($nodes, $dry);
    }

    public function refresh(): bool
    {
        // Another request may have changed the schema since this one began
        $version = $this->project->catalog()->version;
        $this->project->useCatalog(null);

        return $this->project->catalog()->version !== $version;
    }
}
