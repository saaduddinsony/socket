<?php

namespace Socket\Core\GraphQl;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Engine\Engine;
use Socket\Core\Engine\Literal;
use Socket\Core\Project;
use Socket\Core\Rest\Api;
use Socket\Core\Rest\Reader;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\Types;
use Socket\Core\Support\Json;
use Socket\Core\Support\JsonObject;

/**
 * Answers a GraphQL document. Tables are read by Rest\Reader and written by the engine, as the Data
 * API does it, so the access rules of the caller hold in the same places.
 */
final class Executor
{
    /** Fields of one query, fragments written out. Each related table costs one more look at the database. */
    private const FIELDS = 5_000;

    private const TABLES = 100;

    /** Rows of a page where the query names no number, as in pg_graphql */
    private const PAGE = 30;

    private Engine $engine;

    private Reader $reader;

    /** @var array<string,array> */
    private array $fragments = [];

    /** @var array<string,mixed> */
    private array $variables = [];

    private int $fields = 0;

    private int $tables = 0;

    public function __construct(private Project $project, private Caller $caller, private Schema $schema)
    {
        $this->engine = $project->engine();
        // Pages are cut to size here
        $this->reader = new Reader($this->engine, $schema->catalog, $caller, 0);
    }

    /** @param array<string,mixed> $variables decoded JSON */
    public function run(string $query, array $variables, ?string $name): array
    {
        $document = Language::document($query);
        $this->fragments = $document['fragments'];
        $operation = null;
        foreach ($document['operations'] as $one) {
            if ($name === null ? count($document['operations']) === 1 : $one['name'] === $name) {
                $operation = $one;
            }
        }
        if ($operation === null) {
            throw new Problem($name === null ? 'Operation name is required when multiple operations are present' : "Operation \"{$name}\" not found");
        }
        if ($operation['kind'] === 'subscription') {
            throw new Problem('Subscriptions are not supported. Realtime announces changes.');
        }
        $root = $operation['kind'] === 'query' ? 'Query' : 'Mutation';
        $type = $this->schema->type($root) ?? throw new Problem("Unknown type \"{$root}\": this key may not change anything");
        $this->variables = $this->given($operation['vars'], $variables);
        $answers = [];
        $asked = $this->grouped($this->flat($operation['sel'], $root));
        // All of it or nothing
        $work = function () use ($asked, $type, $root, &$answers) {
            foreach ($asked as $key => $field) {
                $answers[$key] = $this->root($type, $root, $field);
            }
        };
        if (array_filter($asked, fn ($field) => ! str_starts_with($field['name'], '__')) === []) {
            $work();
        } else {
            $this->engine->transaction($work, $root === 'Query');
        }

        return $answers;
    }

    private function root(array $type, string $root, array $field): mixed
    {
        if ($field['name'] === '__typename') {
            return $root;
        }
        if ($root === 'Query' && $field['name'] === '__schema') {
            return (new Introspection($this->schema))->schema($field['sel'] ?? throw self::leaf('__schema', '__Schema!'), $this->again(...), $this->plain(...));
        }
        if ($root === 'Query' && $field['name'] === '__type') {
            $name = $this->plain($field['args']['name'] ?? ['k' => 'null', 'v' => null]);

            return (new Introspection($this->schema))->type(is_string($name) ? $name : throw new Problem('Field "__type" needs the argument "name"'), $field['sel'] ?? throw self::leaf('__type', '__Type'), $this->again(...), $this->plain(...));
        }
        $known = $type['fields'][$field['name']] ?? throw self::unknown($field['name'], $root);
        $args = $this->arguments($known, $field);
        $do = $known['do'];
        switch ($do[0]) {
            case 'node':
                return $this->node($args['nodeId'], $field);
            case 'rows':
                return $this->page($this->schema->catalog->tables[$do[1]], $args, $field, "{$this->schema->names[$do[1]]}Connection");
            case 'call':
                return $this->call($this->schema->catalog->functions[$do[1]][0], $known, $args, $field);
        }

        return $this->change($do[0], $do[1], $args, $field, Schema::bare($known['type']));
    }

    // ------------------------------------------------------------------ selections

    private static function unknown(string $field, string $type): Problem
    {
        return new Problem("Unknown field \"{$field}\" on type {$type}");
    }

    private static function leaf(string $field, string $type): Problem
    {
        return new Problem("Field \"{$field}\" of type \"{$type}\" must have a selection of subfields");
    }

    /**
     * The fields of a selection for one type, with fragments written out and @skip and @include heeded
     *
     * @return list<array>
     */
    private function flat(array $selections, string $type, array $within = [], bool $again = false): array
    {
        $list = [];
        foreach ($selections as $item) {
            if (! $this->wanted($item['dirs'])) {
                continue;
            }
            if ($item['t'] === 'field') {
                if (! $again && ++$this->fields > self::FIELDS) {
                    throw new Problem('The query asks for too many fields');
                }
                $list[] = $item;

                continue;
            }
            $on = $item['on'] ?? null;
            $inner = $item['sel'] ?? null;
            $inside = $within;
            if ($item['t'] === 'spread') {
                if (in_array($item['name'], $within, true)) {
                    throw new Problem("Cannot spread fragment \"{$item['name']}\" within itself");
                }
                $fragment = $this->fragments[$item['name']] ?? throw new Problem("Unknown fragment \"{$item['name']}\"");
                [$on, $inner] = [$fragment['on'], $fragment['sel']];
                $inside[] = $item['name'];
                if (! $again && ++$this->fields > self::FIELDS) {
                    throw new Problem('The query asks for too many fields');
                }
            }
            if ($on === null || $on === $type || in_array($on, $this->schema->type($type)['interfaces'] ?? [], true)) {
                array_push($list, ...$this->flat($inner, $type, $inside, $again));
            } elseif (! str_starts_with($on, '__') && $this->schema->type($on) === null) {
                throw new Problem("Unknown type \"{$on}\"");
            }
        }

        return $list;
    }

    /** The same, once a query has passed: for each row that is written out */
    public function again(array $selections, string $type): array
    {
        return $this->flat($selections, $type, again: true);
    }

    private function wanted(array $directives): bool
    {
        foreach ($directives as $directive) {
            if (! in_array($directive['name'], ['skip', 'include'], true)) {
                throw new Problem("Unknown directive \"@{$directive['name']}\"");
            }
            $if = $this->plain($directive['args']['if'] ?? throw new Problem("Directive \"@{$directive['name']}\" needs the argument \"if\""));
            if (! is_bool($if)) {
                throw new Problem("The argument \"if\" of \"@{$directive['name']}\" must be a Boolean");
            }
            if ($if === ($directive['name'] === 'skip')) {
                return false;
            }
        }

        return true;
    }

    /** Fields that share a key in the answer become one. @param list<array> $flat @return array<string,array> */
    public function grouped(array $flat): array
    {
        $fields = [];
        foreach ($flat as $field) {
            $was = $fields[$field['key']] ?? null;
            if ($was === null) {
                $fields[$field['key']] = $field;

                continue;
            }
            if ($was['name'] !== $field['name'] || $was['args'] != $field['args']) {
                throw new Problem("Fields \"{$field['key']}\" conflict because they ask for different things. Use different aliases on the fields.");
            }
            if ($field['sel'] !== null) {
                $fields[$field['key']]['sel'] = [...($was['sel'] ?? []), ...$field['sel']];
            }
        }

        return $fields;
    }

    /** What a field asks for, whatever it is called in the answer */
    private static function mark(array $field): string
    {
        return $field['name'].($field['args'] === [] ? '' : ' '.md5(serialize($field['args'])));
    }

    // ------------------------------------------------------------------ values that came with the query

    /** @return array<string,mixed> */
    private function given(array $declared, array $sent): array
    {
        $values = [];
        foreach ($declared as $name => $var) {
            if (array_key_exists($name, $sent)) {
                $values[$name] = $sent[$name];
            } elseif (isset($var['default'])) {
                $values[$name] = $this->plain($var['default']);
            } elseif (str_ends_with($var['type'], '!')) {
                throw new Problem("Variable \"\${$name}\" of required type \"{$var['type']}\" was not provided");
            } else {
                continue;
            }
            // Only checked: it gets its final form where it is used
            $this->accept($values[$name], $var['type'], "Variable \"\${$name}\"");
        }

        return $values;
    }

    /** A written value as PHP holds decoded JSON. A variable that was not sent is an absent value, see absent(). */
    public function plain(array $value): mixed
    {
        switch ($value['k']) {
            case 'var':
                return $this->variables[$value['v']] ?? null;
            case 'int':
                return preg_match('/^-?\d{1,18}$/', $value['v']) ? (int) $value['v'] : $value['v'];
            case 'float':
                return (float) $value['v'];
            case 'list':
                return array_map($this->plain(...), $value['v']);
            case 'object':
                return new JsonObject(array_map($this->plain(...), array_filter($value['v'], fn ($one) => ! $this->absent($one))));
        }

        return $value['v'];
    }

    private function absent(array $value): bool
    {
        return $value['k'] === 'var' && ! array_key_exists($value['v'], $this->variables);
    }

    /** @return array<string,mixed> the arguments that were given, by name, checked against their types */
    private function arguments(array $known, array $field): array
    {
        $args = [];
        foreach ($field['args'] as $name => $value) {
            if (! isset($known['args'][$name])) {
                throw new Problem("Unknown argument \"{$name}\" on field \"{$field['name']}\"");
            }
            if (! $this->absent($value)) {
                $args[$name] = $this->accept($this->plain($value), explode(' = ', $known['args'][$name])[0], "Argument \"{$name}\"");
            }
        }
        foreach ($known['args'] ?? [] as $name => $type) {
            [$type, $default] = explode(' = ', $type) + [1 => null];
            if (! array_key_exists($name, $args)) {
                if ($default !== null) {
                    $args[$name] = json_decode($default);
                } elseif (str_ends_with($type, '!')) {
                    throw new Problem("Field \"{$field['name']}\" needs the argument \"{$name}\" of type \"{$type}\"");
                }
            }
        }

        return $args;
    }

    /** Checks a value and gives it the form in which the engine takes it */
    private function accept(mixed $value, string $type, string $where): mixed
    {
        $wrong = fn () => new Problem("{$where} got an invalid value ".mb_substr(Json::encode($value), 0, 100).". Expected type \"{$type}\".");
        if (str_ends_with($type, '!')) {
            return $value === null ? throw $wrong() : $this->accept($value, substr($type, 0, -1), $where);
        }
        if ($value === null) {
            return null;
        }
        if ($type[0] === '[') {
            $of = substr($type, 1, -1);

            // One value stands for a list of one
            return array_map(fn ($item) => $this->accept($item, $of, $where), is_array($value) && array_is_list($value) ? $value : [$value]);
        }
        $known = $this->schema->type($type) ?? throw new Problem("Unknown type \"{$type}\"");
        if ($known['kind'] === 'ENUM') {
            return is_string($value) && in_array($value, $known['values'], true) ? $value : throw $wrong();
        }
        if ($known['kind'] === 'INPUT_OBJECT') {
            $fields = match (true) {
                $value instanceof JsonObject => $value->fields, $value instanceof \stdClass => [], default => throw $wrong(),
            };
            foreach ($fields as $name => $item) {
                $of = $known['input'][$name] ?? throw new Problem("{$where} has an unknown field \"{$name}\" for type \"{$type}\"");
                $fields[$name] = $this->accept($item, $of, "{$where}, field \"{$name}\",");
            }

            return $fields;
        }
        if ($known['kind'] !== 'SCALAR') {
            throw new Problem("{$where} cannot be of type \"{$type}\"");
        }
        switch ($type) {
            case 'Int':
                return is_int($value) && abs($value) <= 2_147_483_648 ? $value : (is_float($value) && $value === floor($value) && abs($value) < 2_147_483_648 ? (int) $value : throw $wrong());
            case 'Float':
                return is_int($value) || is_float($value) ? $value : throw $wrong();
            case 'Boolean':
                return is_bool($value) ? $value : throw $wrong();
            case 'BigInt':
                return is_int($value) ? $value : (is_string($value) && preg_match('/^[+-]?\d{1,40}$/D', $value) ? $value : throw $wrong());
            case 'BigFloat':
                return is_int($value) || is_float($value) ? $value : (is_string($value) && preg_match('/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d{1,4})?$/D', $value) ? $value : throw $wrong());
            case 'ID':
                return is_int($value) || is_string($value) ? (string) $value : throw $wrong();
            case 'JSON':
                if (! is_string($value)) {
                    return $value;
                }
                try {
                    return Json::decode($value);
                } catch (\JsonException) {
                    throw $wrong();
                }
            case 'Opaque':
                return is_string($value) ? $value : (is_scalar($value) ? Json::encode($value) : throw $wrong());
        }

        return is_string($value) ? $value : throw $wrong();
    }

    // ------------------------------------------------------------------ what a query needs from the database

    /** How a column is read: numbers that JSON would round, and JSON itself, as text */
    private function cell(array $column): string
    {
        $sql = '{t}.'.Db::quote($column['name']);

        return in_array($this->schema->scalar($column['type']), ['BigInt', 'BigFloat', 'JSON', 'Opaque'], true) ? "({$sql})::text" : $sql;
    }

    private static function empty(array $table): array
    {
        return ['table' => $table, 'fields' => [], 'embeds' => [], 'where' => [], 'order' => [], 'limit' => null, 'offset' => 0, 'grouped' => false];
    }

    private function add(array &$plan, array $column): void
    {
        $plan['node']['fields']["c {$column['name']}"] ??= ['key' => "c {$column['name']}", 'sql' => $this->cell($column), 'agg' => false];
    }

    /** One row of a table. @param list<array> $flat @return array{node:array,below:array<string,array>} */
    private function rowPlan(array $table, array $flat): array
    {
        if (++$this->tables > self::TABLES) {
            throw new Problem('The query asks for too many related tables');
        }
        $plan = ['node' => self::empty($table), 'below' => []];
        foreach ($table['pk'] as $name) {
            $this->add($plan, $table['columns'][$name]);
        }
        $name = $this->schema->names["{$table['schema']}.{$table['name']}"];
        $type = $this->schema->type($name);
        $related = [];
        foreach ($flat as $field) {
            if ($field['name'] === '__typename') {
                continue;
            }
            $known = $type['fields'][$field['name']] ?? throw self::unknown($field['name'], $name);
            [$do, $what] = $known['do'] + [1 => null];
            if ($do === 'one' || $do === 'many') {
                if ($field['sel'] === null) {
                    throw self::leaf($field['name'], $known['type']);
                }
                $mark = self::mark($field);
                $related[$mark] ??= ['field' => ['sel' => []] + $field, 'known' => $known];
                array_push($related[$mark]['field']['sel'], ...$field['sel']);

                continue;
            }
            if ($field['sel'] !== null) {
                throw new Problem("Field \"{$field['name']}\" must not have a selection since type \"{$known['type']}\" has no subfields");
            }
            $this->arguments($known, $field);
            if ($do === 'column') {
                $this->add($plan, $table['columns'][$what]);
            }
        }
        foreach ($related as $mark => ['field' => $field, 'known' => $known]) {
            [$do, $relation] = $known['do'];
            $args = $this->arguments($known, $field);
            $below = $do === 'one'
                ? $this->rowPlan($relation['target'], $this->flat($field['sel'], $relation['name']))
                : $this->pagePlan($relation['target'], $args, $this->flat($field['sel'], "{$relation['name']}Connection"));
            $plan['below'][$mark] = $below;
            foreach (['e' => $below['node']] + (isset($below['count']) ? ['n' => $below['count']] : []) as $letter => $node) {
                $key = "{$letter} {$mark}";
                $plan['node']['embeds'][$key] = ['rel' => $relation, 'node' => $node, 'inner' => false, 'spread' => false, 'names' => []];
                $plan['node']['fields'][$key] = ['key' => $key, 'embed' => $key, 'agg' => false];
            }
        }

        return $plan;
    }

    /** A page of a table. "count" is a second look at the table, for totalCount. */
    private function pagePlan(array $table, array $args, array $flat): array
    {
        $nodes = [];
        $counts = false;
        $name = $this->schema->names["{$table['schema']}.{$table['name']}"];
        foreach ($flat as $field) {
            switch ($field['name']) {
                case 'edges':
                    foreach ($this->flat($field['sel'] ?? throw self::leaf('edges', "[{$name}Edge!]!"), "{$name}Edge") as $edge) {
                        if ($edge['name'] === 'node') {
                            array_push($nodes, ...$this->flat($edge['sel'] ?? throw self::leaf('node', "{$name}!"), $name));
                        } elseif (! in_array($edge['name'], ['cursor', '__typename'], true)) {
                            throw self::unknown($edge['name'], "{$name}Edge");
                        }
                    }
                    break;
                case 'pageInfo':
                    foreach ($this->flat($field['sel'] ?? throw self::leaf('pageInfo', 'PageInfo!'), 'PageInfo') as $info) {
                        if (! isset($this->schema->type('PageInfo')['fields'][$info['name']]) && $info['name'] !== '__typename') {
                            throw self::unknown($info['name'], 'PageInfo');
                        }
                    }
                    break;
                case 'totalCount':
                    $counts = true;
                    break;
                case '__typename':
                    break;
                default:
                    throw self::unknown($field['name'], "{$name}Connection");
            }
        }
        $plan = $this->rowPlan($table, $nodes);

        // The order, which the primary key makes complete
        $columns = $this->schema->sortable($table);
        $order = [];
        foreach ($args['orderBy'] ?? [] as $item) {
            foreach ($item as $as => $direction) {
                if ($direction !== null) {
                    $order[$columns[$as]['name']] ??= [$columns[$as], str_starts_with($direction, 'Desc'), str_ends_with($direction, 'First')];
                }
            }
        }
        foreach ($table['pk'] as $key) {
            $order[$key] ??= [$table['columns'][$key], false, false];
        }
        [$first, $last, $offset] = [$args['first'] ?? null, $args['last'] ?? null, $args['offset'] ?? 0];
        [$after, $before] = [$args['after'] ?? null, $args['before'] ?? null];
        if ($first !== null && $last !== null) {
            throw new Problem('only one of "first" and "last" may be provided');
        }
        if ($after !== null && $before !== null) {
            throw new Problem('only one of "before" and "after" may be provided');
        }
        if ($first !== null && $before !== null) {
            throw new Problem('"first" may only be used with "after"');
        }
        if ($last !== null && $after !== null) {
            throw new Problem('"last" may only be used with "before"');
        }
        if (min($first ?? 0, $last ?? 0, $offset) < 0) {
            throw new Problem('"first", "last" and "offset" must not be negative');
        }
        $backwards = $last !== null || $before !== null;
        $most = max(1, (int) $this->project->setting('api.max_rows', 1000));
        $size = min($first ?? $last ?? min(self::PAGE, $most), $most);
        $node = &$plan['node'];
        foreach ($order as [$column, $desc, $nullsFirst]) {
            $this->add($plan, $column);
            $node['order'][] = ['rel' => null, 'name' => $column['name'], 'path' => [], 'desc' => $desc !== $backwards, 'nulls' => $nullsFirst !== $backwards ? 'first' : 'last'];
        }
        $filter = ($args['filter'] ?? null) === null ? null : ['t' => 'sql', 'sql' => fn (string $alias) => $this->filter($table, $args['filter'], $alias)];
        if ($filter !== null) {
            $node['where'][] = $filter;
        }
        $cursor = $after ?? $before;
        if ($cursor !== null) {
            $values = json_decode((string) base64_decode($cursor, true));
            if (! is_array($values) || count($values) !== count($order) || array_filter($values, fn ($value) => $value !== null && ! is_string($value)) !== []) {
                throw new Problem('The cursor does not belong to this order');
            }
            $node['where'][] = ['t' => 'sql', 'sql' => fn (string $alias) => self::beyond(array_values($order), $values, $backwards, $alias)];
        }
        // One more than was asked for tells whether there are more
        $node['limit'] = $size + 1;
        $node['offset'] = $offset;
        if ($counts) {
            $plan['count'] = ['fields' => [['key' => 'n', 'sql' => 'count(*)', 'agg' => true, 'empty' => '0']], 'where' => $filter === null ? [] : [$filter], 'grouped' => true] + self::empty($table);
        }

        return $plan + ['size' => $size, 'order' => array_keys($order), 'backwards' => $backwards, 'moved' => $cursor !== null || $offset > 0];
    }

    /** The rows that come after the ones a cursor names. @param list<array> $order @param list<?string> $values */
    private static function beyond(array $order, array $values, bool $backwards, string $alias): string
    {
        $ways = [];
        $same = [];
        foreach ($order as $index => [$column, $desc, $nullsFirst]) {
            $sql = "{$alias}.".Db::quote($column['name']);
            $value = $values[$index];
            $first = $nullsFirst !== $backwards;
            if ($value === null) {
                $after = $first ? "{$sql} is not null" : null;
                $equal = "{$sql} is null";
            } else {
                $text = Literal::text($value);
                $after = "{$sql} ".($desc !== $backwards ? '<' : '>')." {$text}".($first || ! $column['nullable'] ? '' : " or {$sql} is null");
                $equal = "{$sql} = {$text}";
            }
            if ($after !== null) {
                $ways[] = '('.implode(' and ', [...$same, "({$after})"]).')';
            }
            $same[] = $equal;
        }

        return $ways === [] ? 'false' : '('.implode(' or ', $ways).')';
    }

    private function filter(array $table, array $filter, string $alias): string
    {
        $columns = $this->schema->columns($table, 'select');
        $tests = [];
        foreach ($filter as $name => $value) {
            if ($value === null) {
                continue;
            }
            if ($name === 'and' || $name === 'or') {
                $list = array_map(fn ($one) => $this->filter($table, $one, $alias), $value);
                $tests[] = $list === [] ? ($name === 'and' ? 'true' : 'false') : '('.implode(" {$name} ", $list).')';
            } elseif ($name === 'not') {
                $tests[] = '(not '.$this->filter($table, $value, $alias).')';
            } elseif ($name === 'nodeId' && ! isset($columns['nodeId'])) {
                if (array_key_exists('eq', $value)) {
                    $keys = $value['eq'] === null ? null : $this->keys($value['eq'], $table);
                    $tests[] = $keys === null ? 'null::boolean' : $this->named($keys, $alias);
                }
            } else {
                foreach ($value as $test => $against) {
                    $tests[] = self::test("{$alias}.".Db::quote($columns[$name]['name']), $test, $against, str_ends_with($columns[$name]['type'], '[]'));
                }
            }
        }

        return $tests === [] ? 'true' : '('.implode(' and ', $tests).')';
    }

    private static function test(string $sql, string $test, mixed $value, bool $array): string
    {
        if ($value === null) {
            // As in SQL: whether something equals null is not known, and "not" does not make it known
            return 'null::boolean';
        }
        if ($test === 'is') {
            return "({$sql} is ".($value === 'NULL' ? 'null' : 'not null').')';
        }
        $text = fn (mixed $one) => Literal::text(is_string($one) ? $one : Json::encode($one));
        if ($test === 'in') {
            return $value === [] ? 'false' : "({$sql} in (".implode(', ', array_map(fn ($one) => $one === null ? 'null' : $text($one), $value)).'))';
        }
        if ($array) {
            return "({$sql} ".['eq' => '=', 'contains' => '@>', 'containedBy' => '<@', 'overlaps' => '&&'][$test].' '.Literal::text(Values::arrayText($value)).')';
        }
        if ($test === 'startsWith') {
            return "({$sql} like ".Literal::text(addcslashes($value, '%_\\').'%').')';
        }

        return "({$sql} ".['eq' => '=', 'neq' => '<>', 'gt' => '>', 'gte' => '>=', 'lt' => '<', 'lte' => '<=', 'like' => 'like', 'ilike' => 'ilike', 'regex' => '~', 'iregex' => '~*'][$test]." {$text($value)})";
    }

    // ------------------------------------------------------------------ identifiers

    private function id(array $table, array $row): string
    {
        return base64_encode(Json::encode([$table['schema'], $table['name'], ...array_map(fn ($name) => in_array(Types::kind($table['columns'][$name]['type']), ['int'], true) ? (int) $row["c {$name}"] : $row["c {$name}"], $table['pk'])]));
    }

    /** The key of the row that a nodeId names, or null when it names none of this table. @return ?array<string,string> */
    private function keys(string $id, array $table): ?array
    {
        $parts = json_decode((string) base64_decode($id, true), true, 3, JSON_BIGINT_AS_STRING);
        if (! is_array($parts) || ! array_is_list($parts) || count($parts) !== count($table['pk']) + 2 || $parts[0] !== $table['schema'] || $parts[1] !== $table['name']) {
            return null;
        }
        $values = array_slice($parts, 2);

        return array_filter($values, fn ($value) => ! is_scalar($value)) === [] ? array_combine($table['pk'], array_map(fn ($value) => is_string($value) ? $value : Json::encode($value), $values)) : null;
    }

    private function named(array $keys, string $alias): string
    {
        return '('.implode(' and ', array_map(fn ($name, $value) => "{$alias}.".Db::quote($name).' = '.Literal::text($value), array_keys($keys), $keys)).')';
    }

    // ------------------------------------------------------------------ answers

    /** @return list<array<string,mixed>> decoded */
    private function rows(array $node, string $extra = ''): array
    {
        $decode = fn (string $json) => json_decode($json, true, 512, JSON_BIGINT_AS_STRING);

        return array_map(fn ($row) => array_map($decode, $row['fields']), $this->reader->rows($node, $extra));
    }

    private function row(array $plan, array $row, array $flat): array
    {
        $table = $plan['node']['table'];
        $name = $this->schema->names["{$table['schema']}.{$table['name']}"];
        $type = $this->schema->type($name);
        $answer = [];
        foreach ($this->grouped($flat) as $key => $field) {
            if ($field['name'] === '__typename') {
                $answer[$key] = $name;

                continue;
            }
            [$do, $what] = $type['fields'][$field['name']]['do'] + [1 => null];
            if ($do === 'id') {
                $answer[$key] = $this->id($table, $row);
            } elseif ($do === 'column') {
                $answer[$key] = self::shown($row["c {$what}"], $type['fields'][$field['name']]['type']);
            } else {
                $mark = self::mark($field);
                $below = $plan['below'][$mark];
                $found = $row["e {$mark}"];
                $answer[$key] = $do === 'one'
                    ? ($found === null ? null : $this->row($below, $found, $this->again($field['sel'], $what['name'])))
                    : $this->pageOf($below, $found, isset($below['count']) ? ($row["n {$mark}"][0]['n'] ?? 0) : null, $this->again($field['sel'], "{$what['name']}Connection"));
            }
        }

        return $answer;
    }

    /** A value as its type is written */
    private static function shown(mixed $value, string $type): mixed
    {
        if ($value === null) {
            return null;
        }
        $type = rtrim($type, '!');
        if ($type[0] === '[') {
            return is_array($value) ? array_map(fn ($one) => self::shown($one, substr($type, 1, -1)), $value) : $value;
        }

        return match ($type) {
            'BigInt', 'BigFloat', 'JSON', 'Opaque' => is_string($value) ? $value : Json::encode($value),
            'Float' => is_int($value) ? (float) $value : $value,
            default => $value,
        };
    }

    /** @param list<array> $rows one more than the page, when there are more */
    private function pageOf(array $plan, array $rows, ?int $total, array $flat): array
    {
        $more = count($rows) > $plan['size'];
        $rows = array_slice($rows, 0, $plan['size']);
        if ($plan['backwards']) {
            $rows = array_reverse($rows);
        }
        $table = $plan['node']['table'];
        $name = $this->schema->names["{$table['schema']}.{$table['name']}"];
        $cursor = fn (?array $row) => $row === null ? null : base64_encode(Json::encode(array_map(fn ($column) => is_string($row["c {$column}"]) || $row["c {$column}"] === null ? $row["c {$column}"] : Json::encode($row["c {$column}"]), $plan['order'])));
        $answer = [];
        foreach ($this->grouped($flat) as $key => $field) {
            switch ($field['name']) {
                case 'totalCount':
                    $answer[$key] = $total;
                    break;
                case 'pageInfo':
                    $answer[$key] = [];
                    foreach ($this->grouped($this->again($field['sel'], 'PageInfo')) as $as => $info) {
                        $answer[$key][$as] = match ($info['name']) {
                            'hasNextPage' => $plan['backwards'] ? $plan['moved'] : $more,
                            'hasPreviousPage' => $plan['backwards'] ? $more : $plan['moved'],
                            'startCursor' => $cursor($rows[0] ?? null),
                            'endCursor' => $cursor($rows === [] ? null : end($rows)),
                            default => 'PageInfo',
                        };
                    }
                    break;
                case 'edges':
                    $edges = $this->grouped($this->again($field['sel'], "{$name}Edge"));
                    $nodes = array_map(fn ($edge) => $edge['name'] === 'node' ? $this->again($edge['sel'], $name) : null, $edges);
                    $answer[$key] = array_map(fn ($row) => array_map(fn ($edge) => match ($edge['name']) {
                        'cursor' => $cursor($row), 'node' => $this->row($plan, $row, $nodes[$edge['key']]), default => "{$name}Edge",
                    }, $edges), $rows);
                    break;
                default:
                    $answer[$key] = "{$name}Connection";
            }
        }

        return $answer;
    }

    // ------------------------------------------------------------------ fields of Query and Mutation

    private function page(array $table, array $args, array $field, string $type): array
    {
        $flat = $this->flat($field['sel'] ?? throw self::leaf($field['name'], $type), $type);
        $plan = $this->pagePlan($table, $args, $flat);
        $asked = array_column($flat, 'name');
        $total = isset($plan['count']) ? $this->reader->count(['fields' => []] + $plan['count']) : null;
        $rows = array_intersect($asked, ['edges', 'pageInfo']) === [] ? [] : $this->rows($plan['node']);

        return $this->pageOf($plan, $rows, $total, $flat);
    }

    private function node(string $id, array $field): ?array
    {
        $sel = $field['sel'] ?? throw self::leaf('node', 'Node');
        $parts = json_decode((string) base64_decode($id, true), true, 3);
        $name = is_array($parts) && is_string($parts[0] ?? null) && is_string($parts[1] ?? null) ? ($this->schema->names["{$parts[0]}.{$parts[1]}"] ?? null) : null;
        if ($name === null) {
            throw new Problem('Invalid value passed to nodeId argument, Error 2');
        }
        $table = $this->schema->catalog->tables["{$parts[0]}.{$parts[1]}"];
        $keys = $this->keys($id, $table) ?? throw new Problem('Invalid value passed to nodeId argument, Error 2');
        $flat = $this->flat($sel, $name);
        $plan = $this->rowPlan($table, $flat);
        $plan['node']['where'][] = ['t' => 'sql', 'sql' => fn (string $alias) => $this->named($keys, $alias)];
        $rows = $this->rows($plan['node']);

        return $rows === [] ? null : $this->row($plan, $rows[0], $flat);
    }

    private function call(array $function, array $known, array $args, array $field): mixed
    {
        $given = [];
        foreach ($function['args'] as $arg) {
            foreach ($args as $name => $value) {
                if ($name === $arg['name'] || str_replace('_', '', strtolower($name)) === str_replace('_', '', strtolower($arg['name']))) {
                    $given[$arg['name']] = $value;
                }
            }
        }
        $source = Api::written($this->schema->catalog, $function, $given, false);
        $type = Schema::bare($known['type']);
        if ($this->schema->type($type)['kind'] !== 'OBJECT') {
            if ($field['sel'] !== null) {
                throw new Problem("Field \"{$field['name']}\" must not have a selection since type \"{$known['type']}\" has no subfields");
            }
            $text = in_array($type, ['BigInt', 'BigFloat', 'JSON', 'Opaque'], true) && $known['type'][0] !== '[';
            $rows = $this->engine->cells($this->caller, 'select '.($text ? "({$source})::text" : $source).' as v', ['v']);

            return self::shown(json_decode($rows[0]['v'] ?? 'null', true, 512, JSON_BIGINT_AS_STRING), $known['type']);
        }
        $table = ['source' => $source] + $this->schema->catalog->rowOf($function['returns']);
        if ($function['setof']) {
            return $this->page($table, array_intersect_key($args, array_flip(['first', 'last', 'before', 'after', 'offset', 'filter', 'orderBy'])), $field, $type);
        }
        $flat = $this->flat($field['sel'] ?? throw self::leaf($field['name'], $known['type']), $type);
        $plan = $this->rowPlan($table, $flat);
        $rows = $this->rows($plan['node']);
        // A function without an answer gives one row of nothing
        $row = $rows[0] ?? null;
        $key = array_map(fn ($name) => $row["c {$name}"] ?? null, $table['pk']);

        return $row === null || in_array(null, $key, true) ? null : $this->row($plan, $row, $flat);
    }

    private function change(string $do, string $key, array $args, array $field, string $type): array
    {
        $table = $this->schema->catalog->tables[$key];
        $asked = $this->flat($field['sel'] ?? throw self::leaf($field['name'], $type), $type);
        $wanted = [];
        $shows = false;
        foreach ($asked as $one) {
            if ($one['name'] === 'records') {
                $shows = true;
                array_push($wanted, ...$this->flat($one['sel'] ?? throw self::leaf('records', "[{$this->schema->names[$key]}!]!"), $this->schema->names[$key]));
            } elseif (! in_array($one['name'], ['affectedCount', '__typename'], true)) {
                throw self::unknown($one['name'], $type);
            }
        }
        $plan = $shows ? $this->rowPlan($table, $wanted) : null;
        $rows = [];
        $see = function (array $keys) use ($plan, $table, &$rows): void {
            foreach (array_chunk($keys, 500) as $chunk) {
                array_push($rows, ...$this->rows($plan['node'], $this->engine->byKeys($table, $chunk, '{t}')));
            }
            // In the order in which they were written
            $place = array_flip(array_map(fn ($key) => implode("\0", array_map(fn ($name) => self::same($key[$name] ?? null), $table['pk'])), $keys));
            $at = fn (array $row) => $place[implode("\0", array_map(fn ($name) => self::same($row["c {$name}"]), $table['pk']))] ?? PHP_INT_MAX;
            usort($rows, fn ($a, $b) => $at($a) <=> $at($b));
        };
        if ($do === 'insert') {
            $objects = $args['objects'];
            if ($objects === []) {
                throw new Problem('At least one record must be provided to objects');
            }
            $columns = $this->schema->columns($table, 'insert');
            $list = array_map(fn ($object) => self::renamed($object, $columns), $objects);
            $used = array_keys(array_replace(...$list));
            $keys = $this->engine->insert($this->caller, $table, $list, $used, null, true, $shows);
            $count = count($list);
            $shows && $see($keys);
        } else {
            $where = ($args['filter'] ?? null) === null ? '' : $this->filter($table, $args['filter'], 't');
            if ($do === 'update') {
                $set = self::renamed($args['set'], $this->schema->columns($table, 'update'));
                if ($set === []) {
                    throw new Problem('At least one mapping required for set argument');
                }
                $keys = $this->engine->update($this->caller, $table, $where, $set, true);
                $count = count($keys);
            } else {
                $count = $this->engine->delete($this->caller, $table, $where, $shows ? $see : null);
            }
            if ($count > $args['atMost']) {
                throw new Problem("{$do} impacts too many records");
            }
            $do === 'update' && $shows && $see($keys);
        }
        $answer = [];
        foreach ($this->grouped($asked) as $as => $one) {
            $answer[$as] = match ($one['name']) {
                'affectedCount' => $count,
                'records' => array_map(fn ($row) => $this->row($plan, $row, $this->again($one['sel'], $this->schema->names[$key])), $rows),
                default => $type,
            };
        }

        return $answer;
    }

    private static function same(mixed $value): string
    {
        return is_string($value) ? strtolower($value) : Json::encode($value);
    }

    /** From the names of GraphQL to those of the table */
    private static function renamed(array $object, array $columns): array
    {
        $row = [];
        foreach ($object as $as => $value) {
            $row[$columns[$as]['name']] = $value;
        }

        return $row;
    }
}
