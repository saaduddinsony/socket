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

    /** Triggers are Socket's own work here, so they simply don't run. Nobody else's do, and no table is held. */
    public function loadQuietly(array $parts, bool $skip): array
    {
        $db = $this->project->db;
        // Rows that point at each other can only arrive while nobody looks. Every link is looked up below.
        $db->run('set foreign_key_checks = 0');
        try {
            return $db->transaction(function () use ($parts, $skip) {
                $rows = new Rows($this->project, Caller::service(), false, quiet: true);
                $keys = [];
                foreach ($parts as $index => ['table' => $table, 'rows' => $list]) {
                    $done = $list === [] ? [] : $rows->insert($table, $list, $skip ? ['columns' => null, 'set' => null] : null, true);
                    $keys[$index] = array_map(fn ($item) => $item['key'], array_filter($done, fn ($item) => $item['did'] === 'insert'));
                }
                $waiting = $this->takeBack($parts, $keys);

                return ['inserted' => array_map(count(...), $keys), 'waiting' => $waiting];
            });
        } finally {
            $db->run('set foreign_key_checks = 1');
        }
    }

    /**
     * Takes the rows out again whose link leads nowhere. One that goes can take others with it, so
     * this goes round until all links hold. The rows that they lead to are held until the end.
     *
     * @param  array<int,array<int,array>>  $keys  by part and row, those that were written
     */
    private function takeBack(array $parts, array &$keys): array
    {
        $db = $this->project->db;
        $catalog = $this->project->catalog();
        $waiting = [];
        $numbers = [];
        foreach ($parts as $part => ['table' => $table]) {
            foreach ($keys[$part] as $row => $key) {
                $numbers[$part][self::word(Catalog::key($table), $key)] = $row;
            }
        }
        /** @var ?array<string,list<array>> $left the rows that went last, by table. At first every row is looked at. */
        $left = null;
        do {
            $gone = [];
            foreach ($parts as $part => ['table' => $table, 'rows' => $rows]) {
                $names = Catalog::key($table);
                $list = implode(', ', array_map(fn ($name) => 'c.'.Db::quote($name), $names));
                $bad = [];
                foreach ($table['fks'] as $link) {
                    $to = $catalog->find(...$link['ref']);
                    $target = implode('.', $link['ref']);
                    $same = implode(' and ', array_map(fn ($own, $other) => 'p.'.Db::quote($other).' = c.'.Db::quote($own), $link['columns'], $link['refcols']));
                    $filled = implode(' and ', array_map(fn ($own) => 'c.'.Db::quote($own).' is not null', $link['columns']));
                    // Later on only rows that pointed at one that went can have lost their link
                    $one = $left === null ? $names : $link['columns'];
                    $pick = $left === null ? $keys[$part] : array_map(fn ($row) => array_combine($link['columns'], array_map(fn ($other) => $row[$other] ?? null, $link['refcols'])), $left[$target] ?? []);
                    foreach (array_chunk($pick, 500) as $chunk) {
                        [$these, $params] = self::these('c.', $one, $chunk);
                        $missing = $db->all("select {$list} from ".Db::quote($table['phys']).' c left join '.Db::quote($to['phys'])." p on {$same} where {$these} and {$filled} and p.".Db::quote($link['refcols'][0]).' is null lock in share mode', $params);
                        foreach ($missing as $key) {
                            // A key that the database writes in another way, such as 1.50 for 1.5, can't be told apart. Then nothing is written.
                            $row = $numbers[$part][self::word($names, $key)] ?? throw new SqlError("insert or update on table \"{$table['name']}\" violates foreign key constraint \"{$link['name']}\"", '23503');
                            if (! isset($bad[$row])) {
                                $bad[$row] = $keys[$part][$row];
                                $waiting[] = ['part' => $part, 'row' => $row, 'link' => $link['name'], 'to' => $target];
                            }
                        }
                    }
                }
                foreach (array_chunk($bad, 500) as $chunk) {
                    [$these, $params] = self::these('', $names, $chunk);
                    $db->run('delete from '.Db::quote($table['phys'])." where {$these}", $params);
                }
                foreach ($bad as $row => $key) {
                    unset($keys[$part][$row]);
                    $gone["{$table['schema']}.{$table['name']}"][] = $key + $rows[$row];
                }
            }
            $left = $gone;
        } while ($gone !== []);
        usort($waiting, fn ($a, $b) => [$a['part'], $a['row']] <=> [$b['part'], $b['row']]);

        return $waiting;
    }

    /** A condition that picks rows by their keys @return array{0:string,1:list<mixed>} */
    private static function these(string $of, array $names, array $keys): array
    {
        $line = '('.implode(', ', array_fill(0, count($names), '?')).')';
        $params = [];
        foreach ($keys as $key) {
            foreach ($names as $name) {
                $params[] = $key[$name];
            }
        }

        return ['('.implode(', ', array_map(fn ($name) => $of.Db::quote($name), $names)).') in ('.implode(', ', array_fill(0, count($keys), $line)).')', $params];
    }

    private static function word(array $names, array $key): string
    {
        return implode("\0", array_map(fn ($name) => (string) $key[$name], $names));
    }

    public function quietly(array $tables, \Closure $work): mixed
    {
        return $this->project->db->transaction(fn () => $work(new \Socket\Core\Data\Own($this->project, true)));
    }

    public function build(string $sql, bool $dry, \Closure $rows): void
    {
        $nodes = array_map(Parser::statement(...), Lexer::statements($sql));
        if (! $dry) {
            // Tables that were made are taken back one by one. What is written into Socket's own, such as a function, needs this.
            $nodes[] = fn (Applier $applier) => $applier->withoutForeignKeys(fn () => $this->project->db->transaction(fn () => $rows(), 1));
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
