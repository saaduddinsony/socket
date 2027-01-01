<?php

namespace Socket\Core\Sql;

use Socket\Core\Db\Db;
use Socket\Core\Project;

/**
 * How far vectors are apart, on databases that cannot count that: pgvector's <=>, <->, <#> and <+>.
 *
 * One side has to be the same for the whole query, as in every search. The distances to it are counted here, before the
 * query runs, and the query looks them up by the fingerprint of each vector. The numbers of a vector are kept once in a
 * short form, since reading them from text is what takes long.
 *
 * With many vectors only the nearest ones are counted in full. The signs of their numbers show which those are, and how
 * far the others are apart roughly, as an index of pgvector does.
 */
final class Near
{
    /** So many are counted in full */
    public const FULL = 3000;

    /** With more than that, so many of the nearest */
    private const NEAREST = 1500;

    private const NAMES = ['<=>' => 'cosine_distance', '<->' => 'l2_distance', '<#>' => 'negative_inner_product', '<+>' => 'l1_distance'];

    public static function isDistance(string $op): bool
    {
        return isset(self::NAMES[$op]);
    }

    /** @return ?string the operator that does what a function of pgvector does */
    public static function named(string $function): ?string
    {
        return array_flip(self::NAMES)[$function] ?? null;
    }

    public static function of(Compiler $c, string $op, X $l, X $r, array $node, Scope $scope): X
    {
        foreach ([$l, $r] as $x) {
            if (! in_array($x->kind(), ['vector', 'unknown', 'null'], true)) {
                throw new SqlError("operator does not exist: {$l->type} {$op} {$r->type}", '42883');
            }
        }
        [$one, $two] = [self::fixed($c, $l, $node['l'], $scope), self::fixed($c, $r, $node['r'], $scope)];
        if ($one !== null && $two !== null) {
            return $c->value($one === [] || $two === [] ? null : self::apart($op, self::same($one, $two), $two), 'double precision');
        }
        if ($one === null && $two === null) {
            throw SqlError::unsupported('Distances between two columns. One side has to be the same for the whole query: a value, or a query in brackets');
        }
        [$to, $x, $name] = $one === null ? [$two, $l, $node['l']] : [$one, $r, $node['r']];
        if ($to === []) {
            return new X('null', 'double precision', true);
        }
        while ($name['k'] === 'cast') {
            $name = $name['e'];
        }
        if ($name['k'] !== 'col' || $c->unsure) {
            throw SqlError::unsupported('Distances from a vector that is worked out for each row');
        }
        $x->key ??= $c->expr($name, $scope)->key;
        $size = Types::size($x->type)[0] ?? null;
        if ($size !== null && $size !== count($to)) {
            throw new SqlError("different vector dimensions {$size} and ".count($to), '22000');
        }
        $found = self::all($c, $op, $to);
        $list = $c->binds->add((string) json_encode(array_map(fn ($key, $far) => [$key, $far], array_keys($found), $found)));

        // The limit keeps the database from reading the list anew for each row
        return new X("(select zn.d from (select zj.k, zj.d from json_table({$list}, '$[*]' columns (k bigint path '$[0]', d double path '$[1]')) zj limit 1000000000) zn where zn.k = ".($x->key ?? self::key($x->sql)).')', 'double precision');
    }

    /** A number for the contents of a vector, in SQL */
    public static function key(string $sql): string
    {
        return "cast(conv(left(md5({$sql}), 15), 16, 10) as signed)";
    }

    /** @return array<string,string> the columns of a table with an index of pgvector's => the hidden columns with the numbers */
    public static function keys(array $table): array
    {
        $keys = [];
        foreach ($table['indexes'] ?? [] as $index) {
            if (isset($index['hidden']) && in_array($index['method'], ['hnsw', 'ivfflat'], true)) {
                $keys[$index['columns'][0]['name']] = $index['hidden'][0];
            }
        }

        return $keys;
    }

    private static function same(array $one, array $two): array
    {
        return count($one) === count($two) ? $one : throw new SqlError('different vector dimensions '.count($one).' and '.count($two), '22000');
    }

    /** @return ?list<float> the numbers of a side that is the same for every row, [] for null, and null when it is not the same */
    private static function fixed(Compiler $c, X $x, array $node, Scope $scope): ?array
    {
        if (! $x->constant && $node['k'] === 'subq') {
            // A query in brackets that asks nothing of the rows around it
            $alone = new Scope;
            for ($at = $scope; $at !== null; $at = $at->parent) {
                $alone->vars += $at->vars;
            }
            if (array_filter(array_keys($alone->vars), fn ($name) => str_starts_with($name, 'with ')) === []) {
                try {
                    $x = $c->expr($node, $alone);
                    $x->constant = true;
                } catch (SqlError $error) {
                    if (! in_array($error->sqlstate, ['42703', '42P01'], true)) {
                        throw $error;
                    }
                }
            }
        }
        if (! $x->constant) {
            return null;
        }
        $text = $x->literal;
        if ($text === null && $x->sql !== 'null') {
            [$sql, $params] = $c->binds->finish("select {$x->sql} as v");
            $text = $params !== [] && $sql === 'select ? as v' ? $params[0] : $c->db->value($sql, $params);
        }
        if ($text === null) {
            return [];
        }
        $numbers = json_decode((string) $text, true);
        if (! is_array($numbers) || ! array_is_list($numbers) || $numbers === [] || array_filter($numbers, fn ($one) => ! is_int($one) && ! is_float($one)) !== []) {
            throw new SqlError('invalid input syntax for type vector: "'.mb_strcut((string) $text, 0, 100).'"', '22P02');
        }

        return array_map(floatval(...), $numbers);
    }

    /** @param list<float> $one @param list<float> $two */
    private static function apart(string $op, array $one, array $two): ?float
    {
        $sum = $a = $b = 0.0;
        foreach ($one as $at => $x) {
            $y = $two[$at];
            if ($op === '<->') {
                $sum += ($x - $y) * ($x - $y);
            } elseif ($op === '<+>') {
                $sum += abs($x - $y);
            } else {
                $sum += $x * $y;
                $a += $x * $x;
                $b += $y * $y;
            }
        }

        $far = match ($op) {
            '<->' => sqrt($sum), '<+>' => $sum, '<#>' => -$sum,
            // A vector of zeros points nowhere
            default => $a > 0 && $b > 0 ? 1 - max(-1.0, min(1.0, $sum / sqrt($a * $b))) : null,
        };

        return $far !== null && is_finite($far) ? $far : null;
    }

    /** @param list<float> $to @return array<int,?float> how far every vector is that the tables of the query hold */
    private static function all(Compiler $c, string $op, array $to): array
    {
        $db = $c->db;
        $mark = json_encode([$op, $to]);
        foreach ($c->vectors as $place => [$phys, $column, $size, $key]) {
            if ($size === null || $size === count($to)) {
                // The same distance often stands in the list, in WHERE and in ORDER BY
                $c->distances[$mark][$place] ??= self::column($db, Db::quote($c->catalog->tables['ai.vector_cache']['phys']), $phys, $column, $key, $op, $to, array_filter($c->distances, fn ($places) => isset($places[$place])) === []);
            }
        }
        $far = [];
        foreach ($c->distances[$mark] ?? [] as $some) {
            $far += $some;
        }
        foreach ($c->loose as $x) {
            [$sql, $params] = $c->binds->finish("select ".self::key('v')." as id, v from (select {$x->sql} as v) x");
            $row = $db->one($sql, $params);
            $numbers = json_decode((string) ($row['v'] ?? ''), true);
            if (is_array($numbers) && count($numbers) === count($to)) {
                $far[$row['id']] = self::apart($op, $numbers, $to);
            }
        }

        return $far;
    }

    private static function column(Db $db, string $cache, string $phys, string $column, ?string $hidden, string $op, array $to, bool $first): array
    {
        [$table, $vector] = [Db::quote($phys), 'v.'.Db::quote($column)];
        $key = $hidden === null ? self::key($vector) : 'v.'.Db::quote($hidden);
        $far = [];
        if ($db->reading || $db->inTransaction()) {
            // What others wait for is not held here for long: these are counted now, and kept afterwards
            $keep = [];
            for ($from = 0; ($some = self::fresh($db, $cache, $table, $vector, $key, 500, $from)) !== []; $from += 500) {
                foreach ($some as $row) {
                    if ($row['dims'] === count($to)) {
                        $far[$row['id']] = self::apart($op, self::numbers($row['packed']), $to);
                    }
                }
                // As many as fit into memory. The next search or the scheduled command keeps the others.
                if ($first && count($keep) < 12_000_000 / (6 * $some[0]['dims'] + 200)) {
                    array_push($keep, ...$some);
                }
            }
            $keep !== [] && ! $db->reading && $db->afterCommit(fn () => self::keep($db, $cache, $keep));
        } else {
            for ($last = null; ($some = self::fresh($db, $cache, $table, $vector, $key, 500)) !== [] && $some[0]['id'] !== $last; $last = $some[0]['id']) {
                self::keep($db, $cache, $some);
            }
        }
        $all = "from {$cache} c where c.dims = ? and c.id in (select {$key} from {$table} v)";
        $many = (int) $db->value("select count(*) {$all}", [count($to)]);
        $count = function (array $row) use (&$far, $op, $to) {
            $far[$row['id']] = self::apart($op, self::numbers($row['packed']), $to);
        };
        if ($many <= self::FULL) {
            array_map($count, $db->all("select c.id, c.packed {$all}", [count($to)]));
        } else {
            $length = sqrt(array_sum(array_map(fn ($x) => $x * $x, $to)));
            $signs = self::signs($to);
            $differ = implode(' + ', array_map(fn ($at) => "bit_count(c.s{$at} ^ cast(? as signed))", range(0, 7)));
            $nearest = [];
            foreach ($db->all("select c.id, c.norm, ({$differ}) as differ {$all} order by differ", [...$signs, count($to)]) as $row) {
                count($nearest) < self::NEAREST && $nearest[] = $row['id'];
                // The angle between two vectors is about the share of signs in which they differ
                [$cosine, $norm] = [cos(M_PI * $row['differ'] / min(512, count($to))), (float) $row['norm']];
                $far[$row['id']] = match ($op) {
                    '<=>' => $norm > 0 ? 1 - $cosine : null, '<#>' => -$cosine * $norm * $length, '<->' => sqrt(max(0.0, $norm * $norm + $length * $length - 2 * $cosine * $norm * $length)),
                    // The most that it can be
                    default => sqrt(count($to)) * sqrt(max(0.0, $norm * $norm + $length * $length - 2 * $cosine * $norm * $length)),
                };
            }
            foreach (array_chunk($nearest, 500) as $some) {
                array_map($count, $db->all("select c.id, c.packed from {$cache} c where c.id in (".implode(', ', array_fill(0, count($some), '?')).')', $some));
            }
        }

        return $far;
    }

    /** @return list<float> */
    private static function numbers(string $packed): array
    {
        return array_values(unpack('g*', (string) base64_decode($packed)) ?: []);
    }

    /** @return list<array> vectors of a table whose numbers are not kept yet */
    private static function fresh(Db $db, string $cache, string $table, string $vector, string $key, int $most, int $from = 0): array
    {
        $rows = [];
        foreach ($db->all("select {$key} as id, {$vector} as numbers from {$table} v left join {$cache} c on c.id = {$key} where {$key} is not null and c.id is null limit {$most} offset {$from}") as $row) {
            $numbers = array_map(floatval(...), json_decode((string) $row['numbers'], true) ?: []);
            $rows[$row['id']] = ['id' => $row['id'], 'dims' => count($numbers), 'norm' => sqrt(array_sum(array_map(fn ($x) => $x * $x, $numbers))), 'packed' => base64_encode(pack('g*', ...$numbers))]
                + array_combine(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'], self::signs($numbers));
        }

        return array_values($rows);
    }

    /** @param list<array> $rows */
    private static function keep(Db $db, string $cache, array $rows): void
    {
        foreach (array_chunk($rows, 50) as $some) {
            $some = array_map(fn ($row) => $row + ['seen' => gmdate('Y-m-d')], $some);
            $db->run("insert ignore into {$cache} (".implode(', ', array_keys($some[0])).') values '.implode(', ', array_fill(0, count($some), '('.implode(', ', array_fill(0, count($some[0]), '?')).')')), array_merge(...array_map(array_values(...), $some)));
        }
    }

    /** @return list<int> which of the first 512 numbers are above zero, 64 to a number */
    private static function signs(array $numbers): array
    {
        $signs = [];
        for ($part = 0; $part < 8; $part++) {
            $bits = 0;
            for ($at = 0; $at < 64; $at++) {
                $bits = ($bits << 1) | (($numbers[$part * 64 + $at] ?? 0) > 0 ? 1 : 0);
            }
            $signs[] = $bits;
        }

        return $signs;
    }

    /** Reads the numbers of new vectors before somebody searches, and once a day lets go of those that no table holds any more */
    public static function tidy(Project $project, float $until): void
    {
        $db = $project->db;
        if (! $db->mysql) {
            return;
        }
        $cache = $project->sql('{ai.vector_cache}');
        $columns = [];
        foreach ($project->catalog()->tables as $table) {
            foreach ($table['kind'] === 'table' ? $table['columns'] : [] as $name => $column) {
                if (Types::kind($column['type']) === 'vector') {
                    $hidden = self::keys($table)[$name] ?? null;
                    $columns[] = [Db::quote($table['phys']), 'v.'.Db::quote($name), $hidden === null ? self::key('v.'.Db::quote($name)) : 'v.'.Db::quote($hidden)];
                }
            }
        }
        if ($columns === [] && $db->value("select 1 from {$cache} limit 1") === null) {
            return;
        }
        foreach ($columns as [$table, $vector, $key]) {
            while (microtime(true) < $until && ($some = self::fresh($db, $cache, $table, $vector, $key, 200)) !== []) {
                self::keep($db, $cache, $some);
            }
        }
        $today = gmdate('Y-m-d');
        if (microtime(true) < $until && $db->value("select 1 from {$cache} where seen < ? limit 1", [$today]) !== null) {
            foreach ($columns as [$table, $vector, $key]) {
                $db->run("update {$cache} c set c.seen = ? where c.seen < ? and c.id in (select k from (select distinct {$key} as k from {$table} v) x)", [$today, $today]);
            }
            $db->run("delete from {$cache} where seen < ?", [gmdate('Y-m-d', time() - 2 * 86_400)]);
        }
    }
}
