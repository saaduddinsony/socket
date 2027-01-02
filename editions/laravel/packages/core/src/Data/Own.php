<?php

namespace Socket\Core\Data;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Project;

/**
 * Reads and changes Socket's own tables, such as the users. Changes go the same way as an app's,
 * so that a trigger on auth.users runs here as it does on Supabase.
 */
final class Own
{
    /** @param bool $quiet no trigger runs */
    public function __construct(private Project $project, private bool $quiet = false) {}

    private function split(string $name): array
    {
        return explode('.', $name, 2);
    }

    /** @param array<string,mixed> $match @return array{0:string,1:list<mixed>} */
    private function where(array $match): array
    {
        $tests = [];
        $params = [];
        foreach ($match as $column => $value) {
            if ($value === null) {
                $tests[] = Db::quote($column).' is null';
            } elseif (is_array($value)) {
                $tests[] = $value === [] ? '1 = 0' : Db::quote($column).' in ('.implode(', ', array_fill(0, count($value), '?')).')';
                array_push($params, ...$value);
            } else {
                $tests[] = Db::quote($column).' = ?';
                $params[] = $value;
            }
        }

        return [implode(' and ', $tests), $params];
    }

    /** @param array<string,mixed> $match column => value, a list of values, or null */
    public function one(string $table, array $match): ?array
    {
        [$where, $params] = $this->where($match);

        return $this->project->db->one("select * from {$this->project->table($table)} where {$where} limit 1", $params);
    }

    public function all(string $table, array $match = [], string $order = ''): array
    {
        [$where, $params] = $this->where($match);

        return $this->project->db->all("select * from {$this->project->table($table)}".($where === '' ? '' : " where {$where}").($order === '' ? '' : " order by {$order}"), $params);
    }

    private function rows(): Rows
    {
        return new Rows($this->project, Caller::service(), false, quiet: $this->quiet);
    }

    /** @param array<string,mixed> $row values as the database holds them @return array the key of the row */
    public function insert(string $table, array $row): array
    {
        if ($this->project->db->mysql) {
            [$schema, $name] = $this->split($table);

            return $this->rows()->insert($this->project->catalog()->find($schema, $name), [array_map(self::plain(...), $row)], null, true)[0]['key'];
        }
        $columns = implode(', ', array_map(Db::quote(...), array_keys($row)));
        $marks = implode(', ', array_fill(0, count($row), '?'));

        return $this->project->db->one("insert into {$this->project->table($table)} ({$columns}) values ({$marks}) returning *", array_values($row)) ?? [];
    }

    private static function plain(mixed $value): mixed
    {
        return is_bool($value) ? (int) $value : $value;
    }

    /** @return int how many rows matched */
    public function update(string $table, array $match, array $set): int
    {
        if ($this->project->db->mysql) {
            [$schema, $name] = $this->split($table);
            [$where, $params] = $this->where($match);

            return count($this->rows()->update($this->project->catalog()->find($schema, $name), self::closure($where, $params), array_map(fn ($one) => self::plain($one), $set)));
        }
        [$where, $params] = $this->where($match);
        $assign = implode(', ', array_map(fn ($column) => Db::quote($column).' = ?', array_keys($set)));

        return $this->project->db->exec("update {$this->project->table($table)} set {$assign} where {$where}", [...array_values($set), ...$params]);
    }

    public function delete(string $table, array $match): int
    {
        [$where, $params] = $this->where($match);
        if ($this->project->db->mysql) {
            [$schema, $name] = $this->split($table);

            return count($this->rows()->delete($this->project->catalog()->find($schema, $name), self::closure($where, $params)));
        }

        return $this->project->db->exec("delete from {$this->project->table($table)} where {$where}", $params);
    }

    private static function closure(string $where, array $params): \Closure
    {
        return function ($compiler) use ($where, $params) {
            foreach ($params as $value) {
                $where = preg_replace('/\?/', $compiler->binds->add($value), $where, 1);
            }

            return $where === '' ? null : $where;
        };
    }
}
