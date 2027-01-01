<?php

namespace Socket\Core\Pl;

use Socket\Core\Data\Rows;
use Socket\Core\Data\Script;
use Socket\Core\Db\DbError;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\Compiler;
use Socket\Core\Sql\Parser;
use Socket\Core\Sql\Scope;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Sql\X;

/** Runs the functions and triggers of a project on MySQL, one step after another. */
final class Runner
{
    private const STEPS = 200_000;

    private const NAMES = [
        'unique_violation' => '23505', 'foreign_key_violation' => '23503', 'not_null_violation' => '23502', 'check_violation' => '23514',
        'raise_exception' => 'P0001', 'no_data_found' => 'P0002', 'too_many_rows' => 'P0003', 'insufficient_privilege' => '42501',
        'division_by_zero' => '22012', 'invalid_text_representation' => '22P02', 'undefined_table' => '42P01', 'undefined_column' => '42703',
        'duplicate_object' => '42710', 'duplicate_table' => '42P07', 'invalid_parameter_value' => '22023', 'numeric_value_out_of_range' => '22003',
        'invalid_password' => '28P01', 'assert_failure' => 'P0004', 'string_data_right_truncation' => '22001', 'restrict_violation' => '23001',
    ];

    private Rows $rows;

    private Script $script;

    /** @var list<array<string,array>> variables, the innermost block last */
    private array $frames = [];

    /** The function that runs, whose arguments may have its name in front */
    private ?string $function = null;

    private array $returned = [];

    private array $returnTypes = [];

    private int $steps = 0;

    private int $rowCount = 0;

    private ?\Throwable $caught = null;

    public function __construct(Rows $rows)
    {
        $this->rows = $rows;
    }

    private function begin(bool $definer): void
    {
        $this->rows = $this->rows->deeper($definer ? false : $this->rows->enforce);
        $this->script = new Script($this->rows);
    }

    // ------------------------------------------------------------------ ways in

    /** A function whose value is part of a query. @param list<X> $values */
    public function callValue(Compiler $compiler, array $function, array $values): X
    {
        $args = [];
        foreach ($values as $x) {
            [$sql, $params] = $compiler->binds->finish("select {$x->sql}");
            $args[] = $this->rows->db->value($sql, $params);
        }
        $result = $this->call($function, $args);
        if ($result['rows'] !== null) {
            throw SqlError::unsupported("A set of rows from {$function['name']}() as one value");
        }

        return $compiler->value($result['value'], $function['returns'] === 'void' ? 'text' : $function['returns']);
    }

    /** A function whose rows are part of a query. @param list<X> $values @return array{rows:list<array>,types:array<string,string>} */
    public function callRows(Compiler $compiler, array $function, array $values): array
    {
        $args = [];
        foreach ($values as $x) {
            [$sql, $params] = $compiler->binds->finish("select {$x->sql}");
            $args[] = $this->rows->db->value($sql, $params);
        }
        $result = $this->call($function, $args);

        return $result['rows'] !== null ? ['rows' => $result['rows'], 'types' => $result['types']]
            : ['rows' => [[$function['name'] => $result['value']]], 'types' => [$function['name'] => $function['returns']]];
    }

    /**
     * Calls a function with values as the database holds them.
     *
     * @return array{value:mixed,type:?string,rows:?list<array>,types:?array<string,string>}
     */
    public function call(array $function, array $args): array
    {
        if (($function['off'] ?? null) !== null) {
            throw SqlError::unsupported("The function {$function['name']}: {$function['off']}. It");
        }
        $this->begin($function['definer']);
        $frame = [];
        $index = 0;
        foreach ($function['args'] as $arg) {
            $value = $arg['mode'] === 'out' ? null : ($args[$index] ?? null);
            $var = ['type' => $arg['type'], 'value' => $value];
            if ($arg['mode'] !== 'out') {
                $frame['$'.(++$index)] = $var;
            }
            if ($arg['name'] !== null) {
                $frame[$arg['name']] = $var;
            }
        }
        if ($function['strict'] && in_array(null, $args, true)) {
            return ['value' => null, 'type' => $function['returns'], 'rows' => $function['setof'] ? [] : null, 'types' => []];
        }
        $this->frames = [$frame];
        $this->function = $function['name'];
        $row = $this->rowTypes($function);

        return $this->rows->db->transaction(fn () => $function['language'] === 'sql'
            ? $this->callSql($function, $row)
            : $this->callPl($function, $row));
    }

    /** The columns a function's rows have, or null when it gives one plain value. @return ?array<string,string> */
    public function rowTypes(array $function): ?array
    {
        if ($function['table'] !== null) {
            return array_column($function['table'], 'type', 'name');
        }
        $out = array_filter($function['args'], fn ($arg) => in_array($arg['mode'], ['out', 'inout'], true));
        if (count($out) > 1) {
            return array_column($out, 'type', 'name');
        }
        $table = $this->rows->project->catalog()->rowOf($function['returns']);

        return $table === null ? null : array_map(fn ($column) => $column['type'], $table['columns']);
    }

    private function callSql(array $function, ?array $row): array
    {
        $statements = \Socket\Core\Sql\Lexer::statements($function['body']);
        $result = null;
        foreach ($statements as $sql) {
            $result = $this->script->run(Parser::statement($sql), $this->scope());
        }
        if ($function['returns'] === 'void' || $result === null) {
            return ['value' => null, 'type' => 'void', 'rows' => null, 'types' => null];
        }
        $rows = $result['rows'] ?? [];
        $types = $result['cols'] ?? [];
        if ($row !== null) {
            $rows = array_map(fn ($item) => array_combine(array_keys($row), array_values($item)), count($types) === count($row) ? $rows : throw new SqlError("return type mismatch in function {$function['name']}", '42P13'));
            $types = $row;
        } elseif ($function['setof']) {
            $rows = array_map(fn ($item) => [$function['name'] => $this->convert(reset($item), reset($types), $function['returns'])], $rows);
            $types = [$function['name'] => $function['returns']];
        }
        if ($function['setof']) {
            return ['value' => null, 'type' => $function['returns'], 'rows' => $rows, 'types' => $types];
        }
        if ($row !== null) {
            return ['value' => null, 'type' => $function['returns'], 'rows' => array_slice($rows, 0, 1), 'types' => $types, 'single' => true];
        }

        return ['value' => $rows === [] ? null : $this->convert(reset($rows[0]), reset($types), $function['returns']), 'type' => $function['returns'], 'rows' => null, 'types' => null];
    }

    private function callPl(array $function, ?array $row): array
    {
        $block = PlParser::body($function['body']);
        $this->frames[0]['found'] = ['type' => 'boolean', 'value' => 0];
        $this->returnTypes = $row ?? ['value' => $function['returns']];
        foreach ($function['table'] ?? [] as $column) {
            $this->frames[0][$column['name']] = ['type' => $column['type'], 'value' => null];
        }
        $signal = $this->block($block);
        if ($function['setof']) {
            return ['value' => null, 'type' => $function['returns'], 'rows' => $row !== null ? $this->returned : array_map(fn ($item) => [$function['name'] => reset($item)], $this->returned), 'types' => $row ?? [$function['name'] => $function['returns']]];
        }
        $out = array_values(array_filter($function['args'], fn ($arg) => in_array($arg['mode'], ['out', 'inout'], true)));
        if ($out !== []) {
            $values = [];
            foreach ($out as $arg) {
                $values[$arg['name']] = $this->variable($arg['name'])['value'];
            }

            return count($out) === 1 ? ['value' => reset($values), 'type' => $out[0]['type'], 'rows' => null, 'types' => null]
                : ['value' => null, 'type' => 'record', 'rows' => [$values], 'types' => $row, 'single' => true];
        }
        if ($function['returns'] === 'void') {
            return ['value' => null, 'type' => 'void', 'rows' => null, 'types' => null];
        }
        if ($signal === null || $signal[0] !== 'return') {
            throw new SqlError('control reached end of function without RETURN', '2F005');
        }
        if (isset($signal[2])) {
            return ['value' => null, 'type' => $function['returns'], 'rows' => $signal[2]['record'] === null ? [] : [$signal[2]['record']], 'types' => $signal[2]['types'], 'single' => true];
        }
        if ($row !== null) {
            return ['value' => null, 'type' => $function['returns'], 'rows' => [], 'types' => $row, 'single' => true];
        }

        return ['value' => $signal[1] === null ? null : $this->convert($signal[1]['value'], $signal[1]['type'], $function['returns']), 'type' => $function['returns'], 'rows' => null, 'types' => null];
    }

    /** Runs a DO block */
    public function block(array $block): ?array
    {
        $this->script ??= new Script($this->rows);
        $this->frames = $this->frames === [] ? [['found' => ['type' => 'boolean', 'value' => 0]]] : $this->frames;

        return $this->enter($block);
    }

    /** @return ?array the row as the trigger leaves it, or null to skip the row */
    public function trigger(array $trigger, array $table, string $event, ?array $new, ?array $old): ?array
    {
        $catalog = $this->rows->project->catalog();
        $types = array_map(fn ($column) => $column['type'], $table['columns']);
        $base = [
            'new' => ['type' => 'record', 'record' => $new, 'types' => $types],
            'old' => ['type' => 'record', 'record' => $old, 'types' => $types],
            'tg_op' => ['type' => 'text', 'value' => strtoupper($event)],
            'tg_name' => ['type' => 'text', 'value' => $trigger['name']],
            'tg_table_name' => ['type' => 'text', 'value' => $table['name']],
            'tg_relname' => ['type' => 'text', 'value' => $table['name']],
            'tg_table_schema' => ['type' => 'text', 'value' => $table['schema']],
            'tg_when' => ['type' => 'text', 'value' => strtoupper($trigger['timing'])],
            'tg_level' => ['type' => 'text', 'value' => strtoupper($trigger['each'])],
            'tg_argv' => ['type' => 'text[]', 'value' => json_encode($trigger['args'])],
            'tg_nargs' => ['type' => 'integer', 'value' => count($trigger['args'])],
            'found' => ['type' => 'boolean', 'value' => 0],
        ];
        [$schema, $name] = $trigger['function'];
        $function = $catalog->functions[($schema ?? 'public').'.'.$name][0] ?? null;
        if ($function === null) {
            $built = Hooks::run($this->rows, ($schema ?? 'public').'.'.$name, $trigger, $table, $event, $new, $old);
            if ($built !== false) {
                return $built;
            }
            throw new SqlError("function {$name}() does not exist", '42883');
        }
        if (($function['off'] ?? null) !== null) {
            return $new ?? $old;
        }
        $this->begin($function['definer']);
        $this->frames = [$base];
        if ($trigger['when'] !== null && ! $this->truth(Parser::expression($trigger['when']))) {
            return $new ?? $old;
        }
        $signal = $this->enter(PlParser::body($function['body']));
        if ($signal === null || $signal[0] !== 'return') {
            throw new SqlError('control reached end of trigger procedure without RETURN', '2F005');
        }
        if (isset($signal[2])) {
            return $signal[2]['record'];
        }

        // `return null` skips the row before a change, and means nothing after it
        return $trigger['timing'] === 'before' && $trigger['each'] === 'row' ? null : ($new ?? $old);
    }

    // ------------------------------------------------------------------ variables

    private function scope(): Scope
    {
        $scope = new Scope;
        foreach ($this->frames as $frame) {
            $scope->vars = $frame + $scope->vars;
            foreach ($frame as $name => $var) {
                $scope->vars[$name] = $var;
            }
        }

        if ($this->function !== null) {
            [$scope->function, $scope->own] = [$this->function, $this->frames[0] ?? []];
        }

        return $scope;
    }

    private function variable(string $name): array
    {
        for ($i = count($this->frames) - 1; $i >= 0; $i--) {
            if (isset($this->frames[$i][$name])) {
                return $this->frames[$i][$name];
            }
        }
        throw new SqlError("\"{$name}\" is not a known variable", '42601');
    }

    private function assign(string $target, mixed $value, string $type): void
    {
        [$name, $field] = array_pad(explode('.', $target, 2), 2, null);
        for ($i = count($this->frames) - 1; $i >= 0; $i--) {
            if (! isset($this->frames[$i][$name])) {
                continue;
            }
            $var = &$this->frames[$i][$name];
            if ($field !== null) {
                if (! isset($var['types'][$field])) {
                    throw new SqlError("record \"{$name}\" has no field \"{$field}\"", '42703');
                }
                $var['record'] ??= array_fill_keys(array_keys($var['types']), null);
                $var['record'][$field] = $this->convert($value, $type, $var['types'][$field]);

                return;
            }
            if (! empty($var['constant'])) {
                throw new SqlError("variable \"{$name}\" is declared CONSTANT", '22005');
            }
            $var['value'] = $this->convert($value, $type, $var['type']);

            return;
        }
        throw new SqlError("\"{$name}\" is not a known variable", '42601');
    }

    /** PL/pgSQL gives a value the type of its variable, by way of its text if need be */
    private function convert(mixed $value, string $from, string $to): mixed
    {
        if ($value === null || $from === $to || in_array($to, ['void', 'record', 'trigger'], true)) {
            return $value;
        }
        if (Types::kind($from) === Types::kind($to) && ! in_array(Types::kind($to), ['int', 'text', 'array'], true)) {
            return $value;
        }
        $text = Values::toText($value, $from === 'null' ? 'text' : $from);

        return Values::fromText($text, $to, $this->rows->project->catalog()->enumOf($to));
    }

    private function setRecord(string $name, ?array $row, array $types): void
    {
        for ($i = count($this->frames) - 1; $i >= 0; $i--) {
            if (isset($this->frames[$i][$name])) {
                $this->frames[$i][$name]['record'] = $row;
                if ($this->frames[$i][$name]['open'] ?? true) {
                    $this->frames[$i][$name]['types'] = $types;
                } elseif ($row !== null) {
                    $this->frames[$i][$name]['record'] = array_combine(array_keys($this->frames[$i][$name]['types']), array_values($row));
                }

                return;
            }
        }
    }

    // ------------------------------------------------------------------ values

    /** @return array{value:mixed,type:string} */
    private function evaluate(array $node): array
    {
        if ($node['k'] === 'col' && count($node['p']) === 1) {
            for ($i = count($this->frames) - 1; $i >= 0; $i--) {
                $var = $this->frames[$i][$node['p'][0]] ?? null;
                if ($var !== null && ! array_key_exists('record', $var)) {
                    return ['value' => $var['value'], 'type' => $var['type']];
                }
            }
        }
        if ($node['k'] === 'col' && count($node['p']) === 2) {
            for ($i = count($this->frames) - 1; $i >= 0; $i--) {
                $var = $this->frames[$i][$node['p'][0]] ?? null;
                if ($var !== null && isset($var['types'][$node['p'][1]])) {
                    return ['value' => $var['record'][$node['p'][1]] ?? null, 'type' => $var['types'][$node['p'][1]]];
                }
            }
        }
        if ($node['k'] === 'lit') {
            return match ($node['type']) {
                'null' => ['value' => null, 'type' => 'null'],
                'bool' => ['value' => (int) $node['v'], 'type' => 'boolean'],
                'int' => ['value' => (int) $node['v'], 'type' => 'bigint'],
                'num' => ['value' => $node['v'], 'type' => 'numeric'],
                default => ['value' => $node['v'], 'type' => 'text'],
            };
        }
        if ($node['k'] === 'func' && $node['args'] === []) {
            $name = ($node['schema'] ? $node['schema'].'.' : '').$node['name'];
            if ($name === 'now') {
                return ['value' => $this->rows->now(), 'type' => 'timestamp with time zone'];
            }
        }
        $done = $this->script->effect($node, $this->scope());
        if ($done !== null) {
            return $done;
        }
        $compiler = $this->rows->compiler();
        $x = $compiler->settle($compiler->expr($node, $this->scope()));
        [$sql, $params] = $compiler->binds->finish("select {$x->sql}");

        return ['value' => $this->rows->db->value($sql, $params), 'type' => $x->type];
    }

    private function truth(array $node): bool
    {
        // The usual tests of a trigger, without asking the database
        if ($node['k'] === 'bin' && in_array($node['op'], ['and', 'or'], true)) {
            $left = $this->truth($node['l']);

            return $node['op'] === 'and' ? $left && $this->truth($node['r']) : $left || $this->truth($node['r']);
        }
        if ($node['k'] === 'is' && $node['what'] === 'null' && $node['e']['k'] === 'col') {
            return ($this->evaluate($node['e'])['value'] === null) !== $node['not'];
        }
        if ($node['k'] === 'bin' && $node['op'] === '=' && $node['l']['k'] === 'col' && str_starts_with($node['l']['p'][0], 'tg_') && $node['r']['k'] === 'lit') {
            return $this->evaluate($node['l'])['value'] === $node['r']['v'];
        }
        $result = $this->evaluate($node);
        if (! in_array(Types::kind($result['type']), ['bool'], true) && $result['type'] !== 'null') {
            throw new SqlError("a condition must be boolean, not {$result['type']}", '42804');
        }

        return $result['value'] !== null && (int) $result['value'] === 1;
    }

    // ------------------------------------------------------------------ steps

    private function enter(array $block): ?array
    {
        $frame = [];
        $this->frames[] = [];
        $at = count($this->frames) - 1;
        foreach ($block['vars'] as $var) {
            $this->frames[$at][$var['name']] = $this->declare($var);
        }
        if ($block['catch'] === []) {
            $signal = $this->run($block['do']);
        } else {
            $frames = $this->frames;
            try {
                $signal = $this->rows->db->transaction(fn () => $this->run($block['do']));
            } catch (SqlError|DbError $error) {
                // What the block did to rows is undone. Its variables keep their values.
                $handler = $this->handler($block['catch'], $error->sqlstate);
                if ($handler === null) {
                    throw $error;
                }
                $this->frames = array_slice($this->frames, 0, $at + 1);
                $this->frames[$at]['sqlerrm'] = ['type' => 'text', 'value' => $error->getMessage()];
                $this->frames[$at]['sqlstate'] = ['type' => 'text', 'value' => $error->sqlstate];
                $outer = $this->caught;
                $this->caught = $error;
                $signal = $this->run($handler);
                $this->caught = $outer;
            }
        }
        $this->frames = array_slice($this->frames, 0, $at);
        if ($signal !== null && $signal[0] === 'exit' && $signal[1] !== null && $signal[1] === $block['label']) {
            return null;
        }

        return $signal;
    }

    private function handler(array $catches, string $state): ?array
    {
        foreach ($catches as $catch) {
            foreach ($catch['when'] as $name) {
                if ($name === 'others' ? ! in_array($state, ['P0004', '57014'], true) : ((self::NAMES[$name] ?? $name) === $state)) {
                    return $catch['do'];
                }
            }
        }

        return null;
    }

    private function declare(array $var): array
    {
        $type = $var['type'];
        $catalog = $this->rows->project->catalog();
        if (is_array($type)) {
            [$what, $names] = $type;
            if ($what === 'rowtype') {
                $table = $catalog->find(count($names) > 1 ? $names[0] : null, end($names)) ?? throw new SqlError('relation "'.end($names).'" does not exist', '42P01');

                return ['type' => 'record', 'record' => null, 'types' => array_map(fn ($column) => $column['type'], $table['columns']), 'open' => false];
            }
            $column = array_pop($names);
            if (count($names) === 0 || isset($this->frames[count($this->frames) - 1][$names[0]])) {
                $type = 'text';
            } else {
                $table = $catalog->find(count($names) > 1 ? $names[0] : null, end($names));
                $type = $table['columns'][$column]['type'] ?? throw new SqlError("column \"{$column}\" does not exist", '42703');
            }
        }
        if ($type === 'record') {
            return ['type' => 'record', 'record' => null, 'types' => [], 'open' => true];
        }
        $table = $catalog->rowOf($type);
        if ($table !== null) {
            return ['type' => 'record', 'record' => null, 'types' => array_map(fn ($column) => $column['type'], $table['columns']), 'open' => false];
        }
        $value = null;
        if ($var['default'] !== null) {
            $given = $this->evaluate($var['default']);
            $value = $this->convert($given['value'], $given['type'], $type);
        }

        return ['type' => $type, 'value' => $value] + ($var['constant'] ? ['constant' => true] : []);
    }

    /** @return ?array ['return', value, row] or ['exit'|'continue', label] when the steps end early */
    private function run(array $steps): ?array
    {
        foreach ($steps as $step) {
            if (++$this->steps > self::STEPS) {
                throw new SqlError('The function took too many steps', '57014');
            }
            $signal = $this->step($step);
            if ($signal !== null) {
                return $signal;
            }
        }

        return null;
    }

    private function step(array $step): ?array
    {
        switch ($step['s']) {
            case 'nothing':
                return null;
            case 'block':
                return $this->enter($step);
            case 'set':
                $row = $this->recordOf($step['e']);
                if ($row !== null && ! str_contains($step['to'], '.')) {
                    $this->setRecord($step['to'], $row['record'], $row['types']);

                    return null;
                }
                $result = $this->evaluate($step['e']);
                $this->assign($step['to'], $result['value'], $result['type']);

                return null;
            case 'if':
                foreach ($step['when'] as [$condition, $then]) {
                    if ($this->truth($condition)) {
                        return $this->run($then);
                    }
                }

                return $this->run($step['else']);
            case 'loop':
            case 'while':
                while ($step['s'] === 'loop' || $this->truth($step['if'])) {
                    [$stop, $signal] = $this->turn($step);
                    if ($stop) {
                        return $signal;
                    }
                }

                return null;
            case 'fornumber':
                $from = (int) $this->evaluate($step['from'])['value'];
                $to = (int) $this->evaluate($step['to'])['value'];
                $by = $step['by'] === null ? 1 : (int) $this->evaluate($step['by'])['value'];
                if ($by < 1) {
                    throw new SqlError('BY value of FOR loop must be greater than zero', '22023');
                }
                $this->frames[] = [];
                $at = count($this->frames) - 1;
                for ($n = $from; $step['reverse'] ? $n >= $to : $n <= $to; $n += $step['reverse'] ? -$by : $by) {
                    $this->frames[$at][$step['var']] = ['type' => 'integer', 'value' => $n];
                    [$stop, $signal] = $this->turn($step);
                    if ($stop) {
                        $this->frames = array_slice($this->frames, 0, $at);

                        return $signal;
                    }
                }
                $this->frames = array_slice($this->frames, 0, $at);

                return null;
            case 'foreach':
                $list = $this->evaluate($step['in']);
                $element = Types::element($list['type']) ?? 'text';
                foreach (json_decode($list['value'] ?? '[]', true) as $item) {
                    $this->assign($step['var'], $item === null ? null : Values::fromJson($item, $element), $element);
                    [$stop, $signal] = $this->turn($step);
                    if ($stop) {
                        return $signal;
                    }
                }

                return null;
            case 'forrow':
                $result = $this->query($step);
                $single = count($step['vars']) === 1 && $this->isRecord($step['vars'][0]);
                $this->frames[0]['found']['value'] = $result['rows'] === [] ? 0 : 1;
                foreach ($result['rows'] as $row) {
                    if ($single) {
                        $this->setRecord($step['vars'][0], $row, $result['cols']);
                    } else {
                        $this->into($step['vars'], $row, $result['cols']);
                    }
                    [$stop, $signal] = $this->turn($step);
                    if ($stop) {
                        return $signal;
                    }
                }

                return null;
            case 'exit':
            case 'continue':
                return $step['if'] === null || $this->truth($step['if']) ? [$step['s'], $step['to']] : null;
            case 'return':
                if ($step['e'] === null) {
                    return ['return', null];
                }
                if (isset($this->returnTypes['value']) && $this->returnTypes['value'] === 'void') {
                    return ['return', null];
                }
                $row = $this->recordOf($step['e']);
                if ($row !== null) {
                    return ['return', null, $row];
                }
                if ($step['e']['k'] === 'lit' && $step['e']['type'] === 'null') {
                    return ['return', null];
                }

                return ['return', $this->evaluate($step['e'])];
            case 'return_next':
                $row = $step['e'] === null ? null : $this->recordOf($step['e']);
                if ($row !== null) {
                    $this->returned[] = array_combine(array_keys($this->returnTypes), array_values($row['record']));
                } elseif ($step['e'] === null) {
                    $this->returned[] = array_map(fn ($name) => $this->variable($name)['value'], array_combine(array_keys($this->returnTypes), array_keys($this->returnTypes)));
                } else {
                    $value = $this->evaluate($step['e']);
                    $name = array_key_first($this->returnTypes);
                    $this->returned[] = [$name => $this->convert($value['value'], $value['type'], $this->returnTypes[$name])];
                }

                return null;
            case 'return_query':
                $result = $this->query($step);
                if (count($result['cols']) !== count($this->returnTypes)) {
                    throw new SqlError('structure of query does not match function result type', '42804');
                }
                foreach ($result['rows'] as $row) {
                    $this->returned[] = array_combine(array_keys($this->returnTypes), array_values($row));
                }
                $this->frames[0]['found']['value'] = $result['rows'] === [] ? 0 : 1;

                return null;
            case 'raise':
                $this->raise($step);

                return null;
            case 'assert':
                if (! $this->truth($step['if'])) {
                    throw new SqlError($step['message'] === null ? 'assertion failed' : (string) $this->evaluate($step['message'])['value'], 'P0004');
                }

                return null;
            case 'diagnostics':
                foreach ($step['set'] as $target => $item) {
                    $error = $this->caught;
                    $this->assign($target, match ($item) {
                        'row_count' => $this->rowCount,
                        'message_text' => $error?->getMessage(),
                        'returned_sqlstate' => $error?->sqlstate,
                        'pg_exception_detail' => $error?->details,
                        'pg_exception_hint' => $error?->hint,
                    }, $item === 'row_count' ? 'bigint' : 'text');
                }

                return null;
            case 'sql':
                $this->sql($step);

                return null;
        }
        throw SqlError::unsupported('This step of a function');
    }

    /** One turn of a loop. @return array{0:bool,1:?array} whether the loop ends, and what ends with it */
    private function turn(array $step): array
    {
        $signal = $this->run($step['do']);
        if ($signal === null) {
            return [false, null];
        }
        $mine = $signal[0] !== 'return' && ($signal[1] === null || $signal[1] === $step['label']);
        if ($mine) {
            return [$signal[0] === 'exit', null];
        }

        return [true, $signal];
    }

    private function isRecord(string $name): bool
    {
        for ($i = count($this->frames) - 1; $i >= 0; $i--) {
            if (isset($this->frames[$i][$name])) {
                return array_key_exists('record', $this->frames[$i][$name]);
            }
        }

        return false;
    }

    private function recordOf(array $node): ?array
    {
        if ($node['k'] !== 'col' || count($node['p']) !== 1) {
            return null;
        }
        for ($i = count($this->frames) - 1; $i >= 0; $i--) {
            $var = $this->frames[$i][$node['p'][0]] ?? null;
            if ($var !== null) {
                return array_key_exists('record', $var) ? $var : null;
            }
        }

        return null;
    }

    /** Runs the query of a step, or the text that the function put together for it */
    private function query(array $step): array
    {
        if (! isset($step['dynamic'])) {
            return $this->script->run($step['q'], $this->scope());
        }
        $text = $this->evaluate($step['dynamic']['text']);
        if ($text['value'] === null) {
            throw new SqlError('query string argument of EXECUTE is null', '22004');
        }
        // The text only knows the values it is handed, as $1, $2 and so on
        $scope = new Scope;
        foreach ($step['dynamic']['using'] as $index => $node) {
            $value = $this->evaluate($node);
            $scope->vars['$'.($index + 1)] = ['type' => $value['type'], 'value' => $value['value'], 'constant' => true];
        }
        $result = ['rows' => [], 'cols' => [], 'count' => 0];
        foreach (Lexer::statements((string) $text['value']) as $statement) {
            $result = $this->script->run(Parser::statement($statement), $scope);
        }

        return $result;
    }

    private function sql(array $step): void
    {
        $node = $step['q'] ?? $step['dynamic'];
        $into = $node['into'] ?? null;
        $strict = $node['strict'] ?? false;
        unset($node['into'], $node['strict']);
        $result = $this->query(isset($step['dynamic']) ? $step : ['q' => $node]);
        $count = $result['count'] ?? count($result['rows'] ?? []);
        $this->rowCount = $count;
        $this->frames[0]['found'] = ['type' => 'boolean', 'value' => $count > 0 ? 1 : 0];
        if ($into === null) {
            if (! $step['perform'] && ($node['k'] ?? '') === 'select') {
                throw new SqlError('query has no destination for result data', '42601', hint: 'If you want to discard the results of a SELECT, use PERFORM instead.');
            }

            return;
        }
        $rows = $result['rows'] ?? [];
        if ($strict && count($rows) !== 1) {
            throw $rows === [] ? new SqlError('query returned no rows', 'P0002') : new SqlError('query returned more than one row', 'P0003');
        }
        if (! $strict && ($node['k'] ?? 'select') !== 'select' && count($rows) > 1) {
            throw new SqlError('query returned more than one row', 'P0003', hint: 'Make sure the query returns a single row, or use LIMIT 1.');
        }
        $row = $rows[0] ?? null;
        if (count($into) === 1 && ! str_contains($into[0], '.') && $this->isRecord($into[0])) {
            $this->setRecord($into[0], $row, $result['cols']);

            return;
        }
        $this->into($into, $row ?? array_fill_keys(array_keys($result['cols']), null), $result['cols']);
    }

    private function into(array $targets, array $row, array $types): void
    {
        $values = array_values($row);
        $types = array_values($types);
        foreach ($targets as $index => $target) {
            $this->assign($target, $values[$index] ?? null, $types[$index] ?? 'text');
        }
    }

    private function raise(array $step): void
    {
        if (! empty($step['again'])) {
            throw $this->caught ?? new SqlError('RAISE without parameters cannot be used outside an exception handler', '0Z002');
        }
        $text = null;
        if ($step['format'] !== null) {
            $args = $step['args'];
            $text = preg_replace_callback('/%%|%/', function ($m) use (&$args) {
                if ($m[0] === '%%') {
                    return '%';
                }
                if ($args === []) {
                    throw new SqlError('too few parameters specified for RAISE', '42601');
                }
                $value = $this->evaluate(array_shift($args));

                return Values::toText($value['value'], $value['type'] === 'null' ? 'text' : $value['type']) ?? '<NULL>';
            }, $step['format']);
        }
        $using = [];
        foreach ($step['using'] as $name => $node) {
            $value = $this->evaluate($node);
            $using[$name] = Values::toText($value['value'], $value['type'] === 'null' ? 'text' : $value['type']);
        }
        if ($step['level'] !== 'exception') {
            return;
        }
        $state = $using['errcode'] ?? $step['condition'] ?? 'P0001';
        $state = self::NAMES[$state] ?? $state;
        throw new SqlError($text ?? $using['message'] ?? $step['condition'] ?? $state, $state, $using['detail'] ?? null, $using['hint'] ?? null);
    }
}
