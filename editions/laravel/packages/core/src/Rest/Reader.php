<?php

namespace Socket\Core\Rest;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Engine\Engine;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Support\Json;

/**
 * Reads tables with their related tables, as select= asks for them. Each related table is one
 * more query, whatever the number of rows.
 */
final class Reader
{
    private int $aliases = 0;

    public function __construct(private Engine $engine, private Catalog $catalog, private Caller $caller, private int $maxRows = 1000) {}

    // ------------------------------------------------------------------ understanding the request

    /**
     * @param  list<array{0:string,1:string}>  $pairs  names and values of the address
     * @param  list<string>  $ignore  names that are not filters, such as a function's arguments
     */
    public function plan(array $table, array $pairs, array $ignore = []): array
    {
        $select = '';
        foreach ($pairs as [$name, $value]) {
            if ($name === 'select') {
                $select = $value;
            }
        }
        $node = $this->node($table, Grammar::select($select));
        foreach ($pairs as [$name, $value]) {
            if (in_array($name, ['select', 'columns', 'on_conflict', 'apikey', ...$ignore], true)) {
                continue;
            }
            $this->apply($node, $name, $value);
        }

        return $node;
    }

    private function node(array $table, array $items): array
    {
        $node = ['table' => $table, 'fields' => [], 'embeds' => [], 'where' => [], 'order' => [], 'limit' => null, 'offset' => 0, 'grouped' => false];
        foreach ($items as $item) {
            if ($item['t'] === 'all') {
                foreach ($table['columns'] as $name => $column) {
                    $node['fields'][] = ['key' => $name, 'sql' => '{t}.'.Db::quote($name), 'agg' => false];
                }
            } elseif ($item['t'] === 'column') {
                $node['fields'][] = $this->field($node, $item);
            } else {
                $relation = $this->relation($table, $item);
                $child = $this->node($relation['target'], $item['items']);
                $key = $item['as'] ?? $item['name'];
                if ($item['spread'] && $relation['many']) {
                    throw new Fail(400, 'PGRST119', 'A spread operation on \''.$item['name'].'\' is not possible', 'Only a to-one relationship can be spread');
                }
                $node['embeds'][$key] = ['rel' => $relation, 'node' => $child, 'inner' => $item['join'] === 'inner', 'spread' => $item['spread'], 'names' => [$item['name'], $key]];
                $node['fields'][] = ['key' => $key, 'embed' => $key, 'agg' => false];
            }
        }
        $node['grouped'] = in_array(true, array_column($node['fields'], 'agg'), true);

        return $node;
    }

    private function field(array $node, array $item): array
    {
        if ($item['agg'] === 'count' && ($item['name'] === null || ! isset($node['table']['columns']['count']))) {
            return ['key' => $item['as'] ?? 'count', 'sql' => 'count(*)'.($item['aggCast'] === null ? '' : "::{$item['aggCast']}"), 'agg' => true, 'empty' => '0'];
        }
        if ($item['name'] === 'count' && $item['agg'] === 'count') {
            $item['agg'] = null;
        }
        $sql = $this->expression($node['table'], $item['name'], $item['path']);
        if ($item['cast'] !== null) {
            $sql = "({$sql})::{$item['cast']}";
        }
        $last = $item['path'] === [] ? $item['name'] : $this->lastKey($item);
        if ($item['agg'] !== null) {
            return ['key' => $item['as'] ?? $item['agg'], 'sql' => "{$item['agg']}({$sql})".($item['aggCast'] === null ? '' : "::{$item['aggCast']}"), 'agg' => true, 'empty' => $item['agg'] === 'count' ? '0' : 'null'];
        }

        return ['key' => $item['as'] ?? $last, 'sql' => $sql, 'agg' => false];
    }

    private function lastKey(array $item): string
    {
        // data->0 is named after the last key that is not a number
        foreach (array_reverse($item['path']) as [, $key]) {
            if (! preg_match('/^-?\d+$/', $key)) {
                return $key;
            }
        }

        return $item['name'];
    }

    private function expression(array $table, string $name, array $path, string $alias = '{t}'): string
    {
        if (! isset($table['columns'][$name])) {
            throw new SqlError("column {$table['name']}.{$name} does not exist", '42703');
        }
        $sql = "{$alias}.".Db::quote($name);
        foreach ($path as [$arrow, $key]) {
            $sql .= $arrow.(preg_match('/^-?\d+$/', $key) ? $key : Literal::text($key));
        }

        return $path === [] ? $sql : "({$sql})";
    }

    private function apply(array &$node, string $name, string $value): void
    {
        // Names before a dot lead into a related table
        $at = &$node;
        $rest = $name;
        while (preg_match('/^("[^"]+"|[^.">]+)\.(.+)$/s', $rest, $m) && $rest !== 'not.or' && $rest !== 'not.and') {
            $step = trim($m[1], '"');
            $found = null;
            foreach ($at['embeds'] as $key => $embed) {
                if (in_array($step, $embed['names'], true)) {
                    $found = $key;
                }
            }
            if ($found === null) {
                if (isset($at['table']['columns'][$rest])) {
                    break;
                }
                throw new Fail(400, 'PGRST108', "'{$step}' is not an embedded resource in this request", hint: "Verify that '{$step}' is included in the 'select' query parameter.");
            }
            $at = &$at['embeds'][$found]['node'];
            $rest = $m[2];
        }
        switch ($rest) {
            case 'order':
                $at['order'] = $value === '' ? [] : Grammar::order($value);

                return;
            case 'limit':
            case 'offset':
                if (! preg_match('/^-?\d{1,18}$/', $value)) {
                    if ($value === '') {
                        return;
                    }
                    throw new Fail(400, '22P02', "invalid input syntax for type bigint: \"{$value}\"");
                }
                $at[$rest] = max(0, (int) $value);

                return;
            case 'or':
            case 'and':
            case 'not.or':
            case 'not.and':
                $at['where'][] = Grammar::logic(str_replace('not.', '', $rest), str_starts_with($rest, 'not.'), $value);

                return;
        }
        $field = Grammar::field($rest);
        $at['where'][] = ['t' => 'test', 'test' => Grammar::filter($value)] + $field;
    }

    // ------------------------------------------------------------------ relationships

    /**
     * How a related table hangs on this one.
     *
     * @return array{many:bool,target:array,on:list<array{0:string,1:string}>,through:?array} "on" pairs a column here with one there
     */
    private function relation(array $table, array $item): array
    {
        $own = $table['schema'].'.'.$table['name'];
        $name = $item['name'];
        $hint = $item['hint'];
        $found = [];
        $fits = fn (array $fk, array $extra = []) => $hint === null || $hint === $fk['name'] || (count($fk['columns']) === 1 && $hint === $fk['columns'][0]) || in_array($hint, $extra, true);
        foreach ($table['fks'] ?? [] as $fk) {
            $target = $this->catalog->tables[implode('.', $fk['ref'])] ?? null;
            if ($target === null) {
                continue;
            }
            $byName = $target['name'] === $name && $target['schema'] === $table['schema'];
            if (($byName && $fits($fk, count($fk['refcols']) === 1 && $own !== implode('.', $fk['ref']) ? [$fk['refcols'][0]] : [])) || ($hint === null && ($fk['name'] === $name || $fk['columns'] === [$name]))) {
                $found['one '.$fk['name']] = ['many' => false, 'target' => $target, 'on' => array_map(null, $fk['columns'], $fk['refcols']), 'through' => null, 'fk' => $fk['name']];
            }
        }
        $incoming = $this->catalog->incoming($own);
        foreach ($incoming as ['from' => $from, 'fk' => $fk]) {
            if ($from['schema'] !== $table['schema'] || isset($from['part'])) {
                continue;
            }
            if (($from['name'] === $name && $fits($fk)) || ($hint === null && $fk['name'] === $name)) {
                // To itself, a column's name means the way up unless only this way exists
                if ($from['name'] === $table['name'] && $hint !== null && isset($found['one '.$fk['name']])) {
                    continue;
                }
                $unique = $this->sameSet($from['pk'], $fk['columns']);
                foreach ($from['unique'] as $key) {
                    $unique = $unique || $this->sameSet($key['columns'], $fk['columns']);
                }
                $found['many '.$fk['name']] = ['many' => ! $unique, 'target' => $from, 'on' => array_map(null, $fk['refcols'], $fk['columns']), 'through' => null, 'fk' => $fk['name']];
            }
        }
        if ($found === [] || $hint !== null) {
            foreach ($incoming as ['from' => $middle, 'fk' => $here]) {
                if (isset($middle['part'])) {
                    continue;
                }
                foreach ($middle['fks'] as $there) {
                    $target = $this->catalog->tables[implode('.', $there['ref'])] ?? null;
                    if ($there['name'] === $here['name'] || $target === null || $target['name'] !== $name || $target['schema'] !== $table['schema']) {
                        continue;
                    }
                    if ($hint !== null && ! in_array($hint, [$middle['name'], $here['name'], $there['name']], true)) {
                        continue;
                    }
                    $both = [...$here['columns'], ...$there['columns']];
                    if (array_diff($both, $middle['pk']) !== []) {
                        $unique = array_filter($middle['unique'], fn ($key) => array_diff($both, $key['columns']) === []);
                        if ($unique === []) {
                            continue;
                        }
                    }
                    $found['through '.$middle['name'].' '.$there['name']] = [
                        'many' => true, 'target' => $target, 'on' => array_map(null, $here['refcols'], $here['columns']), 'fk' => $there['name'],
                        'through' => ['table' => $middle, 'on' => array_map(null, $there['columns'], $there['refcols'])],
                    ];
                }
            }
        }
        if ($found === []) {
            throw new Fail(400, 'PGRST200', "Could not find a relationship between '{$table['name']}' and '{$name}' in the schema cache",
                "Searched for a foreign key relationship between '{$table['name']}' and '{$name}'".($hint === null ? '' : " using the hint '{$hint}'")." in the schema '{$table['schema']}', but no matches were found.");
        }
        if (count($found) > 1) {
            $list = array_map(fn ($one) => ['cardinality' => $one['through'] !== null ? 'many-to-many' : ($one['many'] ? 'one-to-many' : 'many-to-one'), 'relationship' => $one['fk'], 'embedding' => "{$table['name']} with {$one['target']['name']}"], array_values($found));
            throw new Fail(300, 'PGRST201', "Could not embed because more than one relationship was found for '{$table['name']}' and '{$name}'", Json::encode($list),
                "Try changing '{$name}' to one of the following: ".implode(', ', array_map(fn ($one) => "'{$name}!{$one['fk']}'", array_values($found))).". Find the desired relationship in the 'details' key.");
        }

        return reset($found);
    }

    private function sameSet(array $a, array $b): bool
    {
        sort($a);
        sort($b);

        return $a === $b && $a !== [];
    }

    // ------------------------------------------------------------------ SQL

    private function source(array $table): string
    {
        return $table['source'] ?? Db::quote($table['schema']).'.'.Db::quote($table['name']);
    }

    /** The conditions of one table, those of its inner joins included. @return list<string> */
    public function conditions(array $node, string $alias): array
    {
        $tests = [];
        foreach ($node['where'] as $item) {
            $tests[] = $this->test($node, $item, $alias);
        }
        foreach ($node['embeds'] as $embed) {
            if ($embed['inner']) {
                $tests[] = $this->exists($embed, $alias);
            }
        }

        return $tests;
    }

    private function exists(array $embed, string $alias): string
    {
        [$from, $tests, $inner] = $this->joined($embed['rel'], $alias);

        return "exists (select 1 from {$from} where ".implode(' and ', [...$tests, ...$this->conditions($embed['node'], $inner)]).')';
    }

    /** @return array{0:string,1:list<string>,2:string} FROM, the conditions that tie it to the row of $alias, and the new alias */
    private function joined(array $relation, string $alias): array
    {
        $number = ++$this->aliases;
        $inner = "r{$number}";
        $from = $this->source($relation['target'])." as {$inner}";
        $side = $inner;
        if ($relation['through'] !== null) {
            $side = "m{$number}";
            $on = implode(' and ', array_map(fn ($pair) => "{$side}.".Db::quote($pair[0])." = {$inner}.".Db::quote($pair[1]), $relation['through']['on']));
            $from .= ' join '.$this->source($relation['through']['table'])." as {$side} on {$on}";
        }

        return [$from, array_map(fn ($pair) => "{$side}.".Db::quote($pair[1])." = {$alias}.".Db::quote($pair[0]), $relation['on']), $inner];
    }

    private function test(array $node, array $item, string $alias): string
    {
        if ($item['t'] === 'sql') {
            // From GraphQL, which has filters of its own
            return $item['sql']($alias);
        }
        if ($item['t'] !== 'test') {
            if ($item['items'] === []) {
                return 'true';
            }
            $sql = '('.implode(" {$item['t']} ", array_map(fn ($inner) => $this->test($node, $inner, $alias), $item['items'])).')';

            return $item['not'] ? "(not {$sql})" : $sql;
        }
        $test = $item['test'];
        if ($item['path'] === [] && ! isset($node['table']['columns'][$item['name']])) {
            foreach ($node['embeds'] as $embed) {
                if (in_array($item['name'], $embed['names'], true) && $test['op'] === 'is' && strtolower($test['value']) === 'null') {
                    return $test['not'] ? $this->exists($embed, $alias) : '(not '.$this->exists($embed, $alias).')';
                }
            }
        }
        $left = $this->expression($node['table'], $item['name'], $item['path'], $alias);
        $type = $item['path'] === [] ? $node['table']['columns'][$item['name']]['type'] : (end($item['path'])[0] === '->>' ? 'text' : 'jsonb');
        $sql = $this->operator($left, $type, $test);

        return $test['not'] ? "(not {$sql})" : $sql;
    }

    private function operator(string $left, string $type, array $test): string
    {
        $value = $test['value'];
        if ($test['mod'] !== null && ! str_ends_with($test['op'], 'fts')) {
            if (! in_array($test['mod'], ['any', 'all'], true) || ! in_array($test['op'], ['eq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch'], true)) {
                throw new Fail(400, 'PGRST100', "The operator {$test['op']}({$test['mod']}) does not exist");
            }
            $values = Values::parseArray($value) ?? throw new Fail(400, '22P02', "malformed array literal: \"{$value}\"");
            $tests = array_map(fn ($one) => $this->operator($left, $type, ['mod' => null, 'value' => (string) $one] + $test), $values);

            return $tests === [] ? ($test['mod'] === 'any' ? 'false' : 'true') : '('.implode($test['mod'] === 'any' ? ' or ' : ' and ', $tests).')';
        }
        $text = Literal::text(...);
        switch ($test['op']) {
            case 'eq':
            case 'neq':
            case 'gt':
            case 'gte':
            case 'lt':
            case 'lte':
                return "({$left} ".['eq' => '=', 'neq' => '<>', 'gt' => '>', 'gte' => '>=', 'lt' => '<', 'lte' => '<='][$test['op']]." {$text($value)})";
            case 'like':
            case 'ilike':
                return "({$left} {$test['op']} {$text(str_replace('*', '%', $value))})";
            case 'match':
            case 'imatch':
                return "({$left} ".($test['op'] === 'match' ? '~' : '~*')." {$text($value)})";
            case 'in':
                $values = Grammar::values($value);

                return $values === [] ? "({$left} = any('{}'))" : "({$left} in (".implode(', ', array_map($text, $values)).'))';
            case 'is':
                $what = strtolower($value);
                if (! in_array($what, ['null', 'not_null', 'true', 'false', 'unknown'], true)) {
                    throw new Fail(400, 'PGRST100', "\"failed to parse filter (is.{$value})\"", 'Use null, not_null, true, false or unknown');
                }

                return "({$left} is ".str_replace('_', ' ', $what).')';
            case 'isdistinct':
                return "({$left} is distinct from {$text($value)})";
            case 'fts':
            case 'plfts':
            case 'phfts':
            case 'wfts':
                $config = $test['mod'] === null ? '' : $text($test['mod']).', ';
                $call = ['fts' => 'to_tsquery', 'plfts' => 'plainto_tsquery', 'phfts' => 'phraseto_tsquery', 'wfts' => 'websearch_to_tsquery'][$test['op']];
                $vector = $type === 'tsvector' ? $left : "to_tsvector({$config}{$left})";

                return "({$vector} @@ {$call}({$config}{$text($value)}))";
            case 'cs':
            case 'cd':
            case 'ov':
                return "({$left} ".['cs' => '@>', 'cd' => '<@', 'ov' => '&&'][$test['op']]." {$text($value)})";
        }

        return "({$left} ".['sl' => '<<', 'sr' => '>>', 'nxr' => '&<', 'nxl' => '&>', 'adj' => '-|-'][$test['op']]." {$text($value)})";
    }

    /** @param ?list<string> $group what the rows are put together by, when they are added up */
    private function order(array $node, string $alias, ?array $group = null): string
    {
        $parts = [];
        foreach ($node['order'] as $item) {
            if ($item['rel'] !== null) {
                $embed = null;
                foreach ($node['embeds'] as $one) {
                    $embed = in_array($item['rel'], $one['names'], true) ? $one : $embed;
                }
                if ($embed === null) {
                    throw new Fail(400, 'PGRST108', "'{$item['rel']}' is not an embedded resource in this request", hint: "Verify that '{$item['rel']}' is included in the 'select' query parameter.");
                }
                if ($embed['rel']['many']) {
                    throw new Fail(400, 'PGRST118', "A related order on '{$item['rel']}' is not possible", "'{$node['table']['name']}' and '{$item['rel']}' do not form a many-to-one or one-to-one relationship");
                }
                [$from, $tests, $inner] = $this->joined($embed['rel'], $alias);
                $sql = '(select '.$this->expression($embed['node']['table'], $item['name'], $item['path'], $inner)." from {$from} where ".implode(' and ', $tests).')';
            } else {
                $sql = $this->expression($node['table'], $item['name'], $item['path'], $alias);
            }
            if ($group !== null && ! in_array($sql, $group, true)) {
                throw new Fail(400, '42803', "column \"{$node['table']['name']}.{$item['name']}\" must appear in the GROUP BY clause or be used in an aggregate function");
            }
            $parts[] = $sql.($item['desc'] ? ' desc' : '').($item['nulls'] === null ? '' : " nulls {$item['nulls']}");
        }

        return $parts === [] ? '' : ' order by '.implode(', ', $parts);
    }

    // ------------------------------------------------------------------ reading

    /**
     * The rows as lists of name => JSON text.
     *
     * @param  ?array{rel:array,keys:list<list<string>>}  $parent  rows of the table above that these belong to
     * @return list<array{fields:array<string,string>,to:list<string>}>
     */
    public function rows(array $node, string $extra = '', ?array $parent = null): array
    {
        $alias = 't'.(++$this->aliases);
        $cells = [];
        $list = [];
        $group = [];
        $add = function (string $sql) use (&$cells, &$list, $alias): string {
            $name = 'c'.count($list);
            $list[] = str_replace('{t}', $alias, $sql).' as '.$name;
            $cells[] = $name;

            return $name;
        };
        foreach ($node['fields'] as $index => $field) {
            if (isset($field['sql'])) {
                $node['fields'][$index]['cell'] = $add($field['sql']);
                if ($node['grouped'] && ! $field['agg']) {
                    $group[] = count($list);
                }
            }
        }
        $links = [];
        foreach ($node['embeds'] as $key => $embed) {
            foreach ($embed['rel']['on'] as [$here]) {
                $links[$key][] = $add('{t}.'.Db::quote($here));
                if ($node['grouped']) {
                    $group[] = count($list);
                }
            }
        }
        $from = $this->source($node['table'])." as {$alias}";
        $where = array_values(array_filter([$extra === '' ? null : str_replace('{t}', $alias, $extra), ...$this->conditions($node, $alias)]));
        $to = [];
        if ($parent !== null) {
            $side = $alias;
            if ($parent['rel']['through'] !== null) {
                $side = 'm'.(++$this->aliases);
                $on = implode(' and ', array_map(fn ($pair) => "{$side}.".Db::quote($pair[0])." = {$alias}.".Db::quote($pair[1]), $parent['rel']['through']['on']));
                $from .= ' join '.$this->source($parent['rel']['through']['table'])." as {$side} on {$on}";
            }
            $columns = [];
            foreach ($parent['rel']['on'] as [, $there]) {
                $columns[] = $sql = "{$side}.".Db::quote($there);
                $to[] = $add($sql);
                if ($node['grouped']) {
                    $group[] = count($list);
                }
            }
            $where[] = $this->among($columns, $parent['keys']);
        }
        $sql = 'select '.implode(', ', $list ?: ['1 as c0'])." from {$from}".($where === [] ? '' : ' where '.implode(' and ', $where))
            .($group === [] ? '' : ' group by '.implode(', ', $group)).$this->order($node, $alias, $node['grouped'] ? array_map(fn ($at) => preg_replace('/ as c\d+$/', '', $list[$at - 1]), $group) : null);
        if ($parent === null) {
            $limit = $node['limit'] === null ? $this->maxRows : ($this->maxRows > 0 ? min($node['limit'], $this->maxRows) : $node['limit']);
            $sql .= ($limit > 0 || $node['limit'] === 0 ? " limit {$limit}" : '').($node['offset'] > 0 ? " offset {$node['offset']}" : '');
        }
        $rows = $this->engine->cells($this->caller, $sql, $cells ?: ['c0']);

        // What belongs to these rows
        $children = [];
        foreach ($node['embeds'] as $key => $embed) {
            $wanted = [];
            foreach ($rows as $row) {
                $tie = array_map(fn ($cell) => $row[$cell], $links[$key]);
                if (! in_array('null', $tie, true)) {
                    $wanted[implode("\0", $tie)] = $tie;
                }
            }
            $children[$key] = [];
            foreach (array_chunk(array_values($wanted), 1000) as $chunk) {
                foreach ($this->rows($embed['node'], '', ['rel' => $embed['rel'], 'keys' => $chunk]) as $child) {
                    $children[$key][implode("\0", $child['to'])][] = $child['fields'];
                }
            }
        }
        $answer = [];
        foreach ($rows as $row) {
            $fields = [];
            foreach ($node['fields'] as $field) {
                if (isset($field['cell'])) {
                    $fields[$field['key']] = $row[$field['cell']];

                    continue;
                }
                $embed = $node['embeds'][$field['embed']];
                $mine = $children[$field['embed']][implode("\0", array_map(fn ($cell) => $row[$cell], $links[$field['embed']]))] ?? [];
                if ($mine === [] && $embed['node']['grouped'] && ! in_array(false, array_column($embed['node']['fields'], 'agg'), true)) {
                    $mine = [array_column($embed['node']['fields'], 'empty', 'key')];
                }
                $mine = array_slice($mine, $embed['node']['offset'], $embed['node']['limit']);
                if ($embed['spread']) {
                    foreach ($this->keys($embed['node']) as $name) {
                        $fields[$name] = $mine[0][$name] ?? 'null';
                    }
                } elseif ($embed['node']['fields'] === []) {
                    // An empty select, as in rel!inner(), only filters
                    continue;
                } else {
                    $fields[$field['key']] = $embed['rel']['many'] ? '['.implode(',', array_map(self::object(...), $mine)).']' : ($mine === [] ? 'null' : self::object($mine[0]));
                }
            }
            $answer[] = ['fields' => $fields, 'to' => array_map(fn ($cell) => $row[$cell], $to)];
        }

        return $answer;
    }

    /** @return list<string> */
    private function keys(array $node): array
    {
        $keys = [];
        foreach ($node['fields'] as $field) {
            if (isset($field['embed']) && $node['embeds'][$field['embed']]['spread']) {
                array_push($keys, ...$this->keys($node['embeds'][$field['embed']]['node']));
            } else {
                $keys[] = $field['key'];
            }
        }

        return $keys;
    }

    /** @param list<string> $columns @param list<list<string>> $keys JSON texts */
    private function among(array $columns, array $keys): string
    {
        $literal = function (string $json): string {
            $value = json_decode($json, false, 512, JSON_BIGINT_AS_STRING);

            return Literal::text(is_string($value) ? $value : $json);
        };
        if ($keys === []) {
            return 'false';
        }
        if (count($columns) === 1) {
            return "{$columns[0]} in (".implode(', ', array_map(fn ($key) => $literal($key[0]), $keys)).')';
        }

        return '('.implode(' or ', array_map(fn ($key) => '('.implode(' and ', array_map(fn ($column, $json) => "{$column} = {$literal($json)}", $columns, $key)).')', $keys)).')';
    }

    /** @param array<string,string> $fields */
    public static function object(array $fields): string
    {
        $parts = [];
        foreach ($fields as $name => $json) {
            $parts[] = Json::encode((string) $name).':'.$json;
        }

        return '{'.implode(',', $parts).'}';
    }

    public function count(array $node): int
    {
        $alias = 't'.(++$this->aliases);
        $where = $this->conditions($node, $alias);
        $rows = $this->engine->cells($this->caller, 'select count(*) as n from '.$this->source($node['table'])." as {$alias}".($where === [] ? '' : ' where '.implode(' and ', $where)), ['n']);

        return (int) $rows[0]['n'];
    }

    /** The filters of a change, for the alias "t" */
    public function filters(array $node): string
    {
        return implode(' and ', $this->conditions($node, 't'));
    }

    /** ORDER BY and LIMIT for a change that asks for them */
    public function hasLimit(array $node): bool
    {
        return $node['limit'] !== null || $node['offset'] > 0;
    }

    public static function isText(string $type): bool
    {
        return Types::kind($type) === 'text';
    }
}
