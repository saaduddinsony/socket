<?php

namespace Socket\Core\Dashboard\Copilot;

use Socket\Core\Dashboard\Query;
use Socket\Core\Dashboard\Who;
use Socket\Core\Project;
use Socket\Core\Sql\Types;

/**
 * The one place where Project Copilot reads rows. The model names a table, columns and conditions, and
 * the SELECT is written here, so there is nothing in it that could reach a column that is kept: no other
 * table, no view, no function of the project, no whole row.
 */
final class Reading
{
    public const MOST = 50;

    private const SIGNS = ['=' => '=', '!=' => '<>', '<>' => '<>', '<' => '<', '<=' => '<=', '>' => '>', '>=' => '>=', 'like' => 'like', 'ilike' => 'ilike'];

    private const SPANS = ['hour', 'day', 'week', 'month', 'year'];

    private const SUMS = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max'];

    private array $table = [];

    /** @var array<string,string> */
    private array $kept = [];

    public function __construct(private Project $project, private Scope $scope) {}

    /** What the model is told to send */
    public static function schema(): array
    {
        $column = ['type' => 'string', 'description' => 'Name of a column'];

        return ['type' => 'object', 'additionalProperties' => false, 'required' => ['table'], 'properties' => [
            'table' => ['type' => 'string', 'description' => 'One table with its schema, like public.orders'],
            'columns' => ['type' => 'array', 'items' => $column, 'description' => 'The columns to read. Leave out for all that are open to you. Not together with "sums".'],
            'where' => ['type' => 'array', 'description' => 'All of these must be true', 'items' => ['type' => 'object', 'required' => ['column', 'is'], 'additionalProperties' => false, 'properties' => [
                'column' => $column,
                'is' => ['type' => 'string', 'enum' => [...array_keys(self::SIGNS), 'in', 'null', 'not null']],
                'value' => ['description' => 'Text, number, true or false. A list for "in". Left out for "null" and "not null".'],
            ]]],
            'group_by' => ['type' => 'array', 'items' => ['type' => 'string'], 'description' => 'Columns to group the sums by. A date can be cut to its hour, day, week, month or year, like created_at:day'],
            'sums' => ['type' => 'array', 'items' => ['type' => 'object', 'required' => ['do'], 'additionalProperties' => false, 'properties' => [
                'do' => ['type' => 'string', 'enum' => self::SUMS], 'column' => ['type' => 'string', 'description' => 'Left out for a count of rows'],
            ]], 'description' => 'What to work out. Each is called like sum_total or count in the answer.'],
            'order_by' => ['type' => 'array', 'items' => ['type' => 'object', 'required' => ['name'], 'additionalProperties' => false, 'properties' => [
                'name' => ['type' => 'string', 'description' => 'A column, a group or a sum of this answer'], 'down' => ['type' => 'boolean', 'description' => 'The largest first'],
            ]]],
            'limit' => ['type' => 'integer', 'description' => 'At most '.self::MOST],
        ]];
    }

    /** @return array{rows:list<array>,more:bool,left_out?:list<array{table:string,columns:list<string>}>} */
    public function read(array $given): array
    {
        $name = $given['table'] ?? null;
        is_string($name) && $name !== '' || Scope::no('Send the name of a table, like public.orders.');
        $this->table = $this->scope->table($name);
        $this->kept = $this->scope->kept($this->table);
        $list = fn (string $key) => is_array($given[$key] ?? null) ? array_values($given[$key]) : [];
        $picked = [];
        $groups = $sums = false;
        foreach ($list('group_by') as $group) {
            is_string($group) || Scope::no('"group_by" is a list of names.');
            [$column, $span] = isset($this->table['columns'][$group]) ? [$group, null] : array_pad(explode(':', $group, 2), 2, null);
            $sql = $this->column($column);
            if ($span !== null) {
                in_array($span, self::SPANS, true) || Scope::no('A date can be cut to its '.implode(', ', self::SPANS).'.');
                in_array(Types::kind($this->table['columns'][$column]['type']), ['ts', 'tstz', 'date'], true) || Scope::no("{$column} is no date.");
                $sql = "date_trunc('{$span}', {$sql})";
            }
            $picked[$span === null ? $column : "{$column}_{$span}"] = $sql;
            $groups = true;
        }
        foreach ($list('sums') as $sum) {
            $do = is_array($sum) ? $sum['do'] ?? null : null;
            in_array($do, self::SUMS, true) || Scope::no('A sum is one of '.implode(', ', self::SUMS).'.');
            $column = $sum['column'] ?? null;
            $column === null || is_string($column) || Scope::no('"column" is a name.');
            $column !== null || $do === 'count' || Scope::no("Name the column for {$do}.");
            $inside = $column === null ? '*' : $this->column($column);
            $picked[$column === null ? 'count' : "{$do}_{$column}"] = $do === 'count_distinct' ? "count(distinct {$inside})" : "{$do}({$inside})";
            $sums = true;
        }
        if ($groups || $sums) {
            $groups && ! $sums && $picked['count'] = 'count(*)';
            $list('columns') === [] || Scope::no('Send either "columns" or "sums". Columns to group by go into "group_by".');
        } else {
            foreach ($list('columns') ?: array_keys(array_diff_key($this->table['columns'], $this->kept)) as $column) {
                is_string($column) || is_int($column) || Scope::no('"columns" is a list of names.');
                $picked[$column] = $this->column((string) $column);
            }
        }
        $picked !== [] || Scope::no('There is no column in this table that you may read.');
        $sql = 'select '.implode(', ', array_map(fn ($name, $text) => "{$text} as ".self::quoted((string) $name), array_keys($picked), $picked)).' from '.self::quoted($this->table['schema']).'.'.self::quoted($this->table['name']);
        $tests = array_map($this->test(...), $list('where'));
        $sql .= $tests === [] ? '' : ' where '.implode(' and ', $tests);
        if ($groups) {
            $sql .= ' group by '.implode(', ', array_slice($picked, 0, count(array_unique($list('group_by')))));
        }
        $order = [];
        foreach ($list('order_by') as $by) {
            $name = is_array($by) ? $by['name'] ?? null : null;
            is_string($name) || Scope::no('"order_by" is a list like [{"name": "created_at", "down": true}].');
            $name = isset($picked[$name]) ? $name : str_replace(':', '_', $name);
            // A name that isn't part of the answer is a column, which has to be open as well
            $order[] = ($picked[$name] ?? ($groups || $sums ? Scope::no("{$name} is not part of this answer. It has ".implode(', ', array_keys($picked)).'.') : $this->column($name))).(($by['down'] ?? false) === true ? ' desc' : '');
        }
        $sql .= $order === [] ? '' : ' order by '.implode(', ', $order);
        $most = max(1, min(self::MOST, is_numeric($given['limit'] ?? null) ? (int) $given['limit'] : self::MOST));

        $db = $this->project->db;
        $was = $db->veiled;
        try {
            // It runs as somebody who may only look, in a transaction that cannot write
            $reply = (new Query($this->project, new Who('', '', '', Who::READ_ONLY)))->run($sql.' limit '.($most + 1));
        } finally {
            $db->veiled = $was;
        }
        $rows = json_decode((string) $reply->body, true, 512, JSON_BIGINT_AS_STRING);
        $reply->status < 400 || Scope::no($rows['formattedError'] ?? 'The database did not answer.');
        $left = $this->kept === [] ? [] : ['left_out' => [['table' => "{$this->table['schema']}.{$this->table['name']}", 'columns' => array_map(fn ($name) => (string) $name, array_keys($this->kept))]]];

        return ['rows' => Safe::rows(array_slice($rows, 0, $most)), 'more' => count($rows) > $most] + $left;
    }

    private static function quoted(string $name): string
    {
        return '"'.str_replace('"', '""', $name).'"';
    }

    /** A column as SQL, when it is there and open */
    private function column(string $name): string
    {
        $key = "{$this->table['schema']}.{$this->table['name']}";
        $open = implode(', ', array_keys(array_diff_key($this->table['columns'], $this->kept)));
        isset($this->table['columns'][$name]) || Scope::no("{$key} has no column {$name}. These are open to you: {$open}");
        isset($this->kept[$name]) && Scope::no("{$key}: {$name} is kept from you because it may hold a secret, so you cannot read, compare or sort by it. These are open: {$open}");

        return self::quoted($name);
    }

    private function test(mixed $given): string
    {
        $is = is_array($given) ? $given['is'] ?? null : null;
        is_string($is) && is_string($given['column'] ?? null) || Scope::no('"where" is a list like [{"column": "status", "is": "=", "value": "paid"}].');
        $column = $this->column($given['column']);
        if ($is === 'null' || $is === 'not null') {
            return "{$column} is {$is}";
        }
        $value = $given['value'] ?? null;
        if ($is === 'in') {
            is_array($value) && $value !== [] && count($value) <= 200 || Scope::no('"in" needs a list of 1 to 200 values.');

            return "{$column} in (".implode(', ', array_map(self::literal(...), $value)).')';
        }
        isset(self::SIGNS[$is]) || Scope::no('"is" must be one of '.implode(', ', [...array_keys(self::SIGNS), 'in', 'null', 'not null']).'.');

        return "{$column} ".self::SIGNS[$is].' '.self::literal($value);
    }

    private static function literal(mixed $value): string
    {
        return match (true) {
            is_bool($value) => $value ? 'true' : 'false',
            is_int($value) => (string) $value,
            is_float($value) && is_finite($value) => rtrim(rtrim(sprintf('%.10F', $value), '0'), '.'),
            is_string($value) && strlen($value) <= 2000 && ! str_contains($value, "\0") => "'".str_replace("'", "''", $value)."'",
            default => Scope::no('A value is a text, a number, true or false. For nothing use "is": "null".'),
        };
    }
}
