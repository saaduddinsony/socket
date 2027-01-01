<?php

namespace Socket\Core\Sql;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Engine\Veil;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Support\Json;

/**
 * Turns parsed Postgres SQL into MySQL SQL.
 *
 * Two rules keep it honest. SQL whose meaning would change is refused, never approximated. And
 * every table is read through the policies of the caller, unless the caller is the service key
 * or the code runs with its owner's rights, so no function or view can be a way around them.
 */
final class Compiler
{
    public Binds $binds;

    /** @var list<string> policies being compiled, to catch one that asks for itself */
    private array $inside = [];

    /** One moment for the whole request, as now() is one moment for a transaction */
    private ?string $now = null;

    /** Inside a view, whose own tables are the business of whoever made it */
    private bool $inView = false;

    /** Gives the secrets of the vault, opened. Only a query with the owner's rights asks for them. */
    public ?\Closure $secrets = null;

    public function __construct(
        public readonly Catalog $catalog,
        public readonly Db $db,
        public readonly Caller $caller,
        /** False while code runs with its owner's rights */
        public bool $enforce = true,
        /** Runs a function of the person's own whose arguments are known: fn(array $function, list $values): X */
        public $callFunction = null,
        /** The same for a function that gives rows: fn(array $function, list $values): array{rows,types} */
        public $callRows = null,
        ?Binds $binds = null,
    ) {
        $this->binds = $binds ?? new Binds;
        $this->enforce = $enforce && ! $caller->isService();
    }

    public function now(): string
    {
        return $this->now ??= \Socket\Core\Support\Time::now();
    }

    /** Lets Socket's own queries name a row that has no primary key */
    public bool $rowNumbers = false;

    public function setNow(string $now): void
    {
        $this->now = $now;
    }

    // ------------------------------------------------------------------ policies

    /**
     * The condition a row must meet for the caller, or null when there is none to meet.
     * No policy means no row: "0".
     *
     * @param  string  $which  'using' for rows that are there, 'check' for rows as they are written
     */
    public function policy(array $table, string $action, string $alias, string $which = 'using'): ?string
    {
        if (! $this->enforce) {
            return null;
        }
        $key = $table['schema'].'.'.$table['name'];
        $mark = "{$key}:{$action}:{$which}";
        if (in_array($mark, $this->inside, true)) {
            throw new SqlError("infinite recursion detected in policy for relation \"{$table['name']}\"", '42P17');
        }
        $this->inside[] = $mark;
        try {
            $allow = [];
            $narrow = [];
            foreach ($this->catalog->policiesFor($key, $action, $this->caller->role) as $policy) {
                $text = $which === 'check' ? ($policy['check'] ?? $policy['using']) : $policy['using'];
                if ($policy['action'] === 'insert' && $which === 'using') {
                    $text = 'false';
                }
                if ($text === null) {
                    // It says nothing about this action, so it opens nothing
                    continue;
                }
                try {
                    $condition = $this->rule($text, $table, $alias);
                } catch (Unsupported) {
                    // A rule that cannot be checked never lets anyone in
                    $condition = '0';
                }
                if ($policy['permissive'] ?? true) {
                    $allow[] = $condition;
                } else {
                    $narrow[] = $condition;
                }
            }
        } finally {
            array_pop($this->inside);
        }
        if ($allow === []) {
            return '0';
        }
        $sql = count($allow) === 1 ? $allow[0] : '('.implode(' or ', $allow).')';

        return implode(' and ', array_map(fn ($part) => "coalesce({$part}, 0)", [$sql, ...$narrow]));
    }

    /** @param  bool  $asked  the caller wrote what is read here, so only what they may read is open */
    public function rowScope(array $table, string $alias, ?Scope $parent = null, bool $asked = false): Scope
    {
        $scope = new Scope($parent);
        $columns = array_map(fn ($column) => $column['type'], $table['columns']);
        $columns = $asked ? $this->close($table, $columns) : $columns;
        $scope->table($alias, $columns);

        return $scope;
    }

    /** The condition of a policy or of a check, which call the table by its own name */
    public function rule(string $text, array $table, string $alias): string
    {
        $scope = (new Scope)->table($table['name'], array_map(fn ($column) => $column['type'], $table['columns']), Db::quote($alias));

        return $this->apart([Db::quote($alias).'.'], fn () => $this->condition(Parser::expression($text), $scope));
    }

    /** SQL with its values written into it, for the places of a table definition that take no parameter */
    public function inline(string $sql): string
    {
        [$sql, $params] = $this->binds->finish($sql);
        $parts = explode('?', $sql);
        $text = array_shift($parts);
        foreach ($parts as $index => $part) {
            $value = $params[$index] ?? null;
            $text .= ($value === null ? 'null' : (is_int($value) ? (string) $value : $this->db->literal((string) $value))).$part;
        }

        return $text;
    }

    /** A boolean expression, as a condition */
    public function condition(array $node, Scope $scope): string
    {
        $x = $this->expr($node, $scope);

        return $this->as($x, 'boolean')->sql;
    }

    // ------------------------------------------------------------------ expressions

    public function expr(array $node, Scope $scope): X
    {
        switch ($node['k']) {
            case 'lit':
                return $this->literal($node);
            case 'col':
                return $this->column($node['p'], $scope);
            case 'param':
                return $this->column(['$'.$node['n']], $scope);
            case 'bin':
                return $this->binary($node, $scope);
            case 'un':
                $x = $this->expr($node['e'], $scope);
                if ($node['op'] === 'not') {
                    return new X('(not '.$this->as($x, 'boolean')->sql.')', 'boolean', $x->constant, aggregate: $x->aggregate);
                }
                if ($x->interval !== null) {
                    return new X('null', 'interval', $x->constant, [-$x->interval[0], -$x->interval[1], -$x->interval[2], $x->interval[3] ?? null]);
                }
                $this->number($x, '-');

                return new X("(-{$x->sql})", $x->type, $x->constant, aggregate: $x->aggregate);
            case 'is':
                $x = $this->expr($node['e'], $scope);
                $sql = match ($node['what']) {
                    'null' => $x->interval !== null ? '0' : "({$this->settle($x)->sql} is null)",
                    'true' => "({$this->as($x, 'boolean')->sql} is true)",
                    'false' => "({$this->as($x, 'boolean')->sql} is false)",
                };

                return new X($node['not'] ? "(not {$sql})" : $sql, 'boolean', $x->constant, aggregate: $x->aggregate);
            case 'distinct':
                [$l, $r] = $this->match($this->expr($node['l'], $scope), $this->expr($node['r'], $scope), 'IS DISTINCT FROM');
                $sql = "({$l->sql} <=> {$r->sql})";

                return new X($node['not'] ? $sql : "(not {$sql})", 'boolean', $l->constant && $r->constant);
            case 'in':
                return $this->in($node, $scope);
            case 'between':
                $e = $this->expr($node['e'], $scope);
                [$l, $a] = $this->match($e, $this->expr($node['a'], $scope), '>=');
                [$h, $b] = $this->match($e, $this->expr($node['b'], $scope), '<=');
                $sql = "({$this->less($a, $l, true)} and {$this->less($h, $b, true)})";

                return new X($node['not'] ? "(not {$sql})" : $sql, 'boolean', $l->constant && $a->constant && $b->constant);
            case 'case':
                return $this->caseWhen($node, $scope);
            case 'cast':
                return $this->cast($this->expr($node['e'], $scope), $node['type']);
            case 'collate':
                $x = $this->settle($this->expr($node['e'], $scope));

                return new X($x->sql, $x->type, $x->constant, aggregate: $x->aggregate, solid: $x->solid, plain: true);
            case 'func':
                return (new Builtins($this))->call($node, $scope);
            case 'array':
                return $this->arrayLiteral($node, $scope);
            case 'arrayq':
                $query = $this->select($node['q'], $scope);
                $column = array_key_first($query['cols']);
                $type = $query['cols'][$column];
                $name = Db::quote($column);
                $json = $this->jsonText(new X("x.{$name}", $type));

                return new X("(select coalesce(".$this->jsonValue("concat('[', group_concat({$json} separator ','), ']')").", ".$this->jsonValue("'[]'").") from ({$query['sql']}) as x)", $type.'[]');
            case 'index':
                return $this->index($node, $scope);
            case 'slice':
                return $this->slice($node, $scope);
            case 'exists':
                $query = $this->select($node['q'], $scope);

                return new X("exists ({$query['sql']})", 'boolean', $query['constant']);
            case 'subq':
                return $this->scalar($node['q'], $scope);
            case 'quant':
                return $this->quantified($node, $scope);
            case 'field':
                return $this->field($node, $scope);
            case 'row':
                throw SqlError::unsupported('A row value here');
            case 'star':
                throw new SqlError('"*" is not allowed here', '42601');
            case 'default':
                throw new SqlError('DEFAULT is not allowed here', '42601');
        }
        throw SqlError::unsupported('This expression');
    }

    private function literal(array $node): X
    {
        return match ($node['type']) {
            'null' => new X('null', 'null', true),
            'bool' => new X($node['v'] ? '1' : '0', 'boolean', true),
            'int' => new X($this->binds->add(Values::fromText($node['v'], 'bigint')), strlen(ltrim($node['v'], '-')) > 9 ? 'bigint' : 'integer', true),
            'num' => new X("cast({$this->binds->add($node['v'])} as decimal(65,20))", 'numeric', true),
            default => new X('', 'unknown', true, literal: $node['v']),
        };
    }

    /** A value of PHP's as a constant of a type */
    public function value(mixed $value, string $type): X
    {
        if ($value === null) {
            return new X('null', $type === 'unknown' ? 'null' : $type, true);
        }
        if (Types::kind($type) === 'json') {
            return new X($this->jsonValue($this->binds->add($value)), $type, true);
        }

        return new X($this->binds->add($value), $type, true);
    }

    /** Settles a literal that nothing gave a type: Postgres makes it text */
    public function settle(X $x): X
    {
        return $x->type === 'unknown' ? new X($this->binds->add($x->literal), 'text', true) : $x;
    }

    private function variable(array $var): X
    {
        return isset($var['sql']) ? new X($var['sql'], $var['type'], $var['constant'] ?? false) : $this->value($var['value'], $var['type']);
    }

    public function column(array $path, Scope $scope): X
    {
        $name = end($path);
        $table = count($path) > 1 ? $path[count($path) - 2] : null;
        for ($at = $scope; $at !== null; $at = $at->parent) {
            if ($table !== null) {
                $source = $at->tables[$table] ?? null;
                if ($name === Catalog::ROWID && $this->rowNumbers && $source !== null) {
                    return new X($source['sql'].'.'.Db::quote($name), 'bigint');
                }
                if ($source !== null && isset($source['cols'][$name])) {
                    return $this->columnOf($source, $name);
                }
                if ($source !== null) {
                    throw new SqlError("column {$table}.{$name} does not exist", '42703');
                }
                if (isset($at->vars[$table]['record'])) {
                    $record = $at->vars[$table];
                    if (! array_key_exists($name, $record['types'])) {
                        throw new SqlError("record \"{$table}\" has no field \"{$name}\"", '42703');
                    }

                    return $this->value($record['record'][$name] ?? null, $record['types'][$name]);
                }
                if ($at->function === $table && isset($at->own[$name])) {
                    return $this->variable($at->own[$name]);
                }
            } else {
                $found = array_filter($at->tables, fn ($source) => isset($source['cols'][$name]));
                if (count($found) > 1) {
                    throw new SqlError("column reference \"{$name}\" is ambiguous", '42702');
                }
                if ($found !== []) {
                    return $this->columnOf(reset($found), $name);
                }
                if (isset($at->vars[$name]) && ! isset($at->vars[$name]['record'])) {
                    return $this->variable($at->vars[$name]);
                }
                // A table's name on its own is the whole row
                if (isset($at->tables[$name])) {
                    return $this->wholeRow($at->tables[$name]);
                }
                if (isset($at->vars[$name]['record'])) {
                    $record = $at->vars[$name];
                    $json = '{'.implode(',', array_map(
                        fn ($field, $type) => Json::encode((string) $field).':'.Values::toJson($record['record'][$field] ?? null, $type),
                        array_keys($record['types']), $record['types'],
                    )).'}';

                    return $this->value($json, 'jsonb');
                }
            }
        }
        if ($table !== null) {
            throw new SqlError("missing FROM-clause entry for table \"{$table}\"", '42P01');
        }
        throw new SqlError("column \"{$name}\" does not exist", '42703');
    }

    /** Stands for the type of a column that the caller has no right to */
    public const CLOSED = '!';

    private static function open(string $type): string
    {
        return str_starts_with($type, self::CLOSED) ? throw new SqlError('permission denied for table '.substr($type, 1), '42501') : $type;
    }

    /** Closes the columns that the caller may not read */
    public function close(array $table, array $columns): array
    {
        if (! $this->enforce) {
            return $columns;
        }
        $may = $this->catalog->grantedColumns($table['schema'].'.'.$table['name'], $this->caller->role, 'select');
        if ($may !== null) {
            foreach (array_diff(array_keys($columns), $may) as $name) {
                $columns[$name] = self::CLOSED.$table['name'];
            }
        }

        return $columns;
    }

    private function columnOf(array $source, string $name): X
    {
        self::open($source['cols'][$name]);

        return new X(($source['sql'] === '' ? '' : $source['sql'].'.').Db::quote($name), $source['cols'][$name], solid: in_array($name, $source['solid'] ?? [], true),
            key: isset($source['keys'][$name]) ? $source['sql'].'.'.Db::quote($source['keys'][$name]) : null);
    }

    private function wholeRow(array $source): X
    {
        $pairs = [];
        foreach ($source['cols'] as $name => $type) {
            self::open($type);
            $pairs[] = $this->binds->add($name).', '.$this->jsonOf(new X($source['sql'].'.'.Db::quote($name), $type));
        }

        return new X('json_object('.implode(', ', $pairs).')', 'jsonb');
    }

    private function field(array $node, Scope $scope): X
    {
        throw SqlError::unsupported('A field of a row value');
    }

    // ------------------------------------------------------------------ operators

    private const ORDER = ['<', '<=', '>', '>='];

    private function binary(array $node, Scope $scope): X
    {
        $op = $node['op'];
        if ($op === 'and' || $op === 'or') {
            $l = $this->as($this->expr($node['l'], $scope), 'boolean');
            $r = $this->as($this->expr($node['r'], $scope), 'boolean');

            return new X("({$l->sql} {$op} {$r->sql})", 'boolean', $l->constant && $r->constant, aggregate: $l->aggregate || $r->aggregate);
        }
        if (in_array($op, ['=', '<>', ...self::ORDER], true) && $node['l']['k'] === 'row' && $node['r']['k'] === 'row') {
            return $this->rows($op, $node['l']['items'], $node['r']['items'], $scope);
        }
        $l = $this->expr($node['l'], $scope);
        $r = $this->expr($node['r'], $scope);
        $x = Near::isDistance($op) ? Near::of($this, $op, $l, $r, $node, $scope) : $this->operate($op, $l, $r, $node, $scope);
        $x->aggregate = $l->aggregate || $r->aggregate;

        return $x;
    }

    /** (a, b) > (1, 2), as pages that start after a row use it */
    private function rows(string $op, array $left, array $right, Scope $scope): X
    {
        if (count($left) !== count($right)) {
            throw new SqlError('unequal number of entries in row expressions', '42601');
        }
        $pairs = [];
        foreach ($left as $index => $item) {
            $pairs[] = $this->match($this->expr($item, $scope), $this->expr($right[$index], $scope), $op);
        }
        if ($op === '=' || $op === '<>') {
            $all = implode(' and ', array_map(fn ($pair) => "({$pair[0]->sql} = {$pair[1]->sql})", $pairs));

            return new X($op === '=' ? "({$all})" : "(not ({$all}))", 'boolean');
        }
        $strict = rtrim($op, '=');
        $sql = null;
        foreach (array_reverse($pairs) as $index => [$l, $r]) {
            $step = $strict === '<' ? $this->less($l, $r, $index === 0 && $op !== $strict) : $this->less($r, $l, $index === 0 && $op !== $strict);
            $sql = $sql === null ? $step : "({$step} or ({$l->sql} = {$r->sql} and {$sql}))";
        }

        return new X($sql, 'boolean');
    }

    /** l < r, or l <= r. Text is put in order the way ORDER BY puts it */
    public function less(X $l, X $r, bool $equal): string
    {
        $op = $equal ? '<=' : '<';
        if ($l->kind() === 'text' && Types::base($l->type) !== 'citext' && ! $l->plain && ! $r->plain) {
            // MariaDB takes a bare placeholder for bytes, which have no such order
            $text = fn (string $sql) => str_starts_with($sql, "\x01") ? "cast({$sql} as char character set utf8mb4)" : $sql;
            [$a, $b] = array_map(fn (X $x) => "({$text($x->sql)} collate utf8mb4_unicode_ci)", [$l, $r]);

            return "({$a} < {$b} or ({$a} = {$b} and {$l->sql} {$op} {$r->sql}))";
        }

        return "({$l->sql} {$op} {$r->sql})";
    }

    public function operate(string $op, X $l, X $r, array $node, Scope $scope): X
    {
        $constant = $l->constant && $r->constant;
        switch ($op) {
            case '=':
            case '<>':
                [$l, $r] = $this->match($l, $r, $op);
                if ($l->kind() === 'json') {
                    // Two documents are equal when each holds the other
                    $sql = "(json_contains({$l->sql}, {$r->sql}) and json_contains({$r->sql}, {$l->sql}))";

                    return new X($op === '=' ? $sql : "(not {$sql})", 'boolean', $constant);
                }

                return new X("({$l->sql} {$op} {$r->sql})", 'boolean', $constant);
            case '<':
            case '<=':
                [$l, $r] = $this->match($l, $r, $op);

                return new X($this->less($l, $r, $op === '<='), 'boolean', $constant);
            case '>':
            case '>=':
                [$l, $r] = $this->match($l, $r, $op);

                return new X($this->less($r, $l, $op === '>='), 'boolean', $constant);
            case '+':
            case '-':
                return $this->add($op, $l, $r);
            case '*':
                if ($l->interval !== null || $r->interval !== null) {
                    [$interval, $factor] = $l->interval !== null ? [$l, $r] : [$r, $l];
                    $this->number($factor, '*');
                    $before = $interval->interval[3] ?? null;

                    return new X('null', 'interval', $constant, [...array_slice($interval->interval, 0, 3), $before === null ? $factor->sql : "({$before} * {$factor->sql})"]);
                }
                [$l, $r] = $this->numbers($l, $r, $op);

                return new X("({$l->sql} * {$r->sql})", $this->wider($l, $r), $constant);
            case '/':
                [$l, $r] = $this->numbers($l, $r, $op);
                if ($l->kind() === 'int' && $r->kind() === 'int') {
                    return new X("({$l->sql} div {$r->sql})", $this->wider($l, $r), $constant);
                }

                return new X("({$l->sql} / {$r->sql})", $this->wider($l, $r), $constant);
            case '%':
                [$l, $r] = $this->numbers($l, $r, $op);

                return new X("mod({$l->sql}, {$r->sql})", $this->wider($l, $r), $constant);
            case '^':
                [$l, $r] = $this->numbers($l, $r, $op);

                return new X("pow({$l->sql}, {$r->sql})", 'double precision', $constant);
            case '||':
                return $this->concat($l, $r);
            case 'like':
            case 'ilike':
            case '~~':
            case '~~*':
            case '!~~':
            case '!~~*':
                $l = $this->as($l, 'text');
                $r = $this->as($r, 'text');
                $escape = isset($node['escape']) ? ' escape '.$this->as($this->expr($node['escape'], $scope), 'text')->sql : '';
                $sql = $op === 'ilike' || str_ends_with($op, '*')
                    ? "(lower({$l->sql}) like lower({$r->sql}){$escape})"
                    : "({$l->sql} like {$r->sql}{$escape})";

                return new X(str_starts_with($op, '!') ? "(not {$sql})" : $sql, 'boolean', $constant);
            case '~':
            case '~*':
            case '!~':
            case '!~*':
                $text = $r->literal;
                $l = $this->as($l, 'text');
                $r = $this->as($r, 'text');
                $pattern = str_ends_with($op, '*') ? "concat('(?i)', {$r->sql})" : $r->sql;
                if ($text !== null) {
                    // Without rows to look at, MySQL would not say that it cannot read the pattern
                    $this->db->value("select '' regexp ?", [$text]);
                }
                $sql = "({$l->sql} regexp {$pattern})";

                return new X(str_starts_with($op, '!') ? "(not {$sql})" : $sql, 'boolean', $constant);
            case '->':
            case '->>':
                $this->isJson($l, $op);
                $path = $this->jsonStep($r);

                return $this->extract($l->sql, $path, $op === '->>', $constant);
            case '#>':
            case '#>>':
                $this->isJson($l, $op);
                $steps = $this->steps($r);

                return $this->extract($l->sql, $this->binds->add('$'.implode('', array_map(fn ($one) => $this->pathStep($one), $steps))), $op === '#>>', $constant);
            case '@>':
            case '<@':
                if ($op === '<@') {
                    [$l, $r] = [$r, $l];
                }
                if ($l->type === 'unknown' && $r->type !== 'unknown') {
                    $l = $this->as($l, $r->type);
                }
                if (! in_array($l->kind(), ['json', 'array'], true)) {
                    throw new SqlError("operator does not exist: {$l->type} {$op} {$r->type}", '42883');
                }

                return new X("(json_contains({$l->sql}, {$this->as($r, $l->type)->sql}))", 'boolean', $constant);
            case '&&':
                return $this->overlaps($l, $r, $constant);
            case '?':
                $this->isJson($l, $op);
                $key = $this->as($r, 'text')->sql;

                return new X("(json_contains_path({$l->sql}, 'one', concat('$.', {$this->bin("json_quote({$key})")})) or ({$this->bin("json_type({$l->sql})")} = 'ARRAY' and json_contains({$l->sql}, json_quote({$key}))))", 'boolean', $constant);
            case '?|':
            case '?&':
                $this->isJson($l, $op);
                $tests = [];
                foreach ($this->steps($r) as $step) {
                    $tests[] = $this->operate('?', $l, new X('', 'unknown', true, literal: $step), $node, $scope)->sql;
                }

                return new X('('.implode($op === '?|' ? ' or ' : ' and ', $tests).')', 'boolean', $constant);
            case '@@':
                return Builtins::textSearch($this, $l, $r);
        }
        throw SqlError::unsupported("The operator {$op}");
    }

    private function isJson(X $x, string $op): void
    {
        if (! in_array($x->kind(), ['json'], true)) {
            throw new SqlError("operator does not exist: {$x->type} {$op}", '42883');
        }
    }

    /** @return list<string> the keys of a path written as '{a,b}' or array['a','b'] */
    public function steps(X $x): array
    {
        if ($x->literal !== null) {
            $steps = Values::parseArray($x->literal);
            if ($steps !== null) {
                return $steps;
            }
        }
        if ($x->items !== null) {
            $steps = [];
            foreach ($x->items as $item) {
                if ($item->literal === null) {
                    throw SqlError::unsupported('A JSON path that is worked out for each row');
                }
                $steps[] = $item->literal;
            }

            return $steps;
        }
        throw SqlError::unsupported('A JSON path that is worked out for each row');
    }

    public function pathStep(string $key): string
    {
        return ctype_digit($key) ? "[{$key}]" : '.'.json_encode($key, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    }

    /** One step into a document, as an SQL text that holds a path */
    private function jsonStep(X $key): string
    {
        if ($key->literal !== null) {
            return $this->binds->add('$.'.json_encode($key->literal, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        }
        if ($key->kind() === 'int') {
            return "concat('$[', {$key->sql}, ']')";
        }

        return "concat('$.', {$this->bin("json_quote({$this->as($key, 'text')->sql})")})";
    }

    public function extract(string $json, string $path, bool $text, bool $constant): X
    {
        if (! $text) {
            return new X("json_extract({$json}, {$path})", 'jsonb', $constant);
        }
        $value = "json_extract({$json}, {$path})";
        $plain = $this->bin("json_unquote({$value})");

        return new X("(case when {$this->bin("json_type({$value})")} = 'NULL' then null else {$plain} end)", 'text', $constant);
    }

    /** Text that MySQL's JSON functions give, compared the way every other text is */
    public function bin(string $sql): string
    {
        return "(convert({$sql} using utf8mb4) collate {$this->db->collation})";
    }

    public function add(string $op, X $l, X $r): X
    {
        $constant = $l->constant && $r->constant;
        if ($l->type === 'unknown' && $r->interval === null && in_array($r->kind(), ['ts', 'tstz', 'date'], true)) {
            $l = $this->as($l, $r->type);
        }
        if ($r->type === 'unknown' && in_array($l->kind(), ['ts', 'tstz', 'date'], true)) {
            $r = $this->cast($r, 'interval');
        }
        if ($l->interval !== null && $r->interval !== null) {
            if (isset($l->interval[3]) || isset($r->interval[3])) {
                throw SqlError::unsupported('Adding intervals of changing length');
            }
            $sign = $op === '-' ? -1 : 1;

            return new X('null', 'interval', $constant, [$l->interval[0] + $sign * $r->interval[0], $l->interval[1] + $sign * $r->interval[1], $l->interval[2] + $sign * $r->interval[2]]);
        }
        if ($l->interval !== null && $op === '+') {
            [$l, $r] = [$r, $l];
        }
        $moment = in_array($l->kind(), ['ts', 'tstz', 'date'], true);
        if ($r->interval !== null) {
            if (! $moment) {
                throw new SqlError("operator does not exist: {$l->type} {$op} interval", '42883');
            }
            [$months, $days, $micros] = $r->interval;
            $factor = $r->interval[3] ?? null;
            $sql = $l->sql;
            $call = $op === '+' ? 'date_add' : 'date_sub';
            foreach ([[$months, 'month'], [$days, 'day'], [$micros, 'microsecond']] as [$amount, $unit]) {
                if ($amount !== 0) {
                    $sql = "{$call}({$sql}, interval ".($factor === null ? $amount : "({$factor} * {$amount})")." {$unit})";
                }
            }

            return new X($l->kind() === 'date' ? "cast({$sql} as datetime(6))" : $sql, $l->kind() === 'date' ? 'timestamp without time zone' : $l->type, $constant);
        }
        if ($moment && in_array($r->kind(), ['ts', 'tstz', 'date'], true) && $op === '-') {
            if ($l->kind() === 'date' && $r->kind() === 'date') {
                return new X("datediff({$l->sql}, {$r->sql})", 'integer', $constant);
            }

            // A length of time worked out for each row, in microseconds
            return new X("timestampdiff(microsecond, {$r->sql}, {$l->sql})", 'interval', $constant);
        }
        if ($l->kind() === 'date' && $r->kind() === 'int') {
            return new X(($op === '+' ? 'date_add' : 'date_sub')."({$l->sql}, interval {$r->sql} day)", 'date', $constant);
        }
        [$l, $r] = $this->numbers($l, $r, $op);

        return new X("({$l->sql} {$op} {$r->sql})", $this->wider($l, $r), $constant);
    }

    private function concat(X $l, X $r): X
    {
        $constant = $l->constant && $r->constant;
        if ($l->kind() === 'array' || $r->kind() === 'array') {
            if ($l->kind() === 'array' && in_array($r->kind(), ['array', 'unknown'], true) && ($r->literal === null || str_starts_with($r->literal, '{'))) {
                return new X("json_merge_preserve({$l->sql}, {$this->as($r, $l->type)->sql})", $l->type, $constant);
            }
            if ($l->kind() === 'array') {
                return new X("json_array_append({$l->sql}, '$', {$this->jsonOf($this->as($r, Types::element($l->type)))})", $l->type, $constant);
            }

            return new X("json_array_insert({$r->sql}, '$[0]', {$this->jsonOf($this->as($l, Types::element($r->type)))})", $r->type, $constant);
        }
        if ($l->kind() === 'json' || $r->kind() === 'json') {
            $l = $this->as($l, 'jsonb');
            $r = $this->as($r, 'jsonb');
            // Of two objects, the right one's keys win as a whole. Anything else becomes one list.
            $keys = "(select concat('{', coalesce(group_concat(concat({$this->bin('json_quote(k)')}, ':null') separator ','), ''), '}') from json_table(json_keys({$r->sql}), '$[*]' columns (k varchar(1000) path '$')) as t)";

            return new X("case when {$this->bin("json_type({$l->sql})")} = 'OBJECT' and {$this->bin("json_type({$r->sql})")} = 'OBJECT' then json_merge_preserve(json_merge_patch({$l->sql}, {$keys}), {$r->sql}) else json_merge_preserve({$l->sql}, {$r->sql}) end", 'jsonb', $constant);
        }

        return new X("concat({$this->as($l, 'text')->sql}, {$this->as($r, 'text')->sql})", 'text', $constant);
    }

    private function overlaps(X $l, X $r, bool $constant): X
    {
        if ($l->type === 'unknown') {
            $l = $this->as($l, $r->type);
        }
        if ($l->kind() !== 'array') {
            throw new SqlError("operator does not exist: {$l->type} && {$r->type}", '42883');
        }
        if ($r->literal !== null) {
            $items = json_decode(Values::fromText($r->literal, $l->type), true);
            $tests = array_map(fn ($item) => "json_contains({$l->sql}, {$this->binds->add(Json::encode($item))})", $items);

            return new X($tests === [] ? "(case when {$l->sql} is not null then 0 end)" : '('.implode(' or ', $tests).')', 'boolean', $constant);
        }
        if ($r->items !== null) {
            $tests = array_map(fn ($item) => "json_contains({$l->sql}, {$this->jsonValue($this->jsonText($this->as($item, Types::element($l->type))))})", array_filter($r->items, fn ($item) => $item->type !== 'null'));

            return new X($tests === [] ? "(case when {$l->sql} is not null then 0 end)" : '('.implode(' or ', $tests).')', 'boolean', $constant);
        }
        if (version_compare($this->db->version, $this->db->maria ? '10.9' : '8.0.17', '<')) {
            throw SqlError::unsupported('Comparing two lists of rows with &&');
        }

        return new X("json_overlaps({$l->sql}, {$r->sql})", 'boolean', $constant);
    }

    public function number(X $x, string $op): void
    {
        if (! in_array($x->kind(), ['int', 'num', 'null'], true)) {
            throw new SqlError("operator does not exist: {$x->type} {$op}", '42883');
        }
    }

    /** @return array{0:X,1:X} */
    private function numbers(X $l, X $r, string $op): array
    {
        if ($l->type === 'unknown') {
            $l = $this->as($l, in_array($r->kind(), ['int', 'num'], true) ? $r->type : 'numeric');
        }
        if ($r->type === 'unknown') {
            $r = $this->as($r, $l->type);
        }
        if (! in_array($l->kind(), ['int', 'num', 'null'], true) || ! in_array($r->kind(), ['int', 'num', 'null'], true)) {
            throw new SqlError("operator does not exist: {$l->type} {$op} {$r->type}", '42883');
        }

        return [$l, $r];
    }

    private function wider(X $l, X $r): string
    {
        foreach (['double precision', 'real', 'numeric', 'bigint', 'integer'] as $type) {
            if (Types::base($l->type) === $type || Types::base($r->type) === $type) {
                return $type;
            }
        }

        return 'integer';
    }

    /**
     * Makes two sides comparable, or says that Postgres would not compare them. MySQL compares
     * anything with anything, and calls 'abc' equal to 0.
     *
     * @return array{0:X,1:X}
     */
    public function match(X $l, X $r, string $op): array
    {
        if ($l->type === 'unknown' && $r->type === 'unknown') {
            return [$this->settle($l), $this->settle($r)];
        }
        if ($l->type === 'unknown') {
            $l = $r->type === 'null' ? $this->settle($l) : $this->as($l, $r->type);
        }
        if ($r->type === 'unknown') {
            $r = $l->type === 'null' ? $this->settle($r) : $this->as($r, $l->type);
        }
        if ($l->interval !== null || $r->interval !== null || $l->type === 'interval') {
            return [$this->micros($l), $this->micros($r)];
        }
        $a = $l->kind();
        $b = $r->kind();
        $groups = [['int', 'num'], ['text', 'uuid', 'other'], ['date', 'ts', 'tstz']];
        $same = $a === $b || $a === 'null' || $b === 'null';
        foreach ($groups as $group) {
            $same = $same || (in_array($a, $group, true) && in_array($b, $group, true));
        }
        if (! $same) {
            throw new SqlError("operator does not exist: {$l->type} {$op} {$r->type}", '42883', hint: 'No operator matches the given name and argument types. You might need to add explicit type casts.');
        }
        if ($a === 'uuid' && $b === 'text') {
            $r = new X("lower({$r->sql})", 'text', $r->constant);
        } elseif ($a === 'text' && $b === 'uuid') {
            $l = new X("lower({$l->sql})", 'text', $l->constant);
        }

        return [$l, $r];
    }

    private function micros(X $x): X
    {
        if ($x->interval === null) {
            return $x;
        }
        $sum = (string) (($x->interval[0] * 30 + $x->interval[1]) * 86_400_000_000 + $x->interval[2]);

        return new X(isset($x->interval[3]) ? "({$x->interval[3]} * {$sum})" : $sum, 'interval', $x->constant);
    }

    // ------------------------------------------------------------------ lists, cases

    private function in(array $node, Scope $scope): X
    {
        if ($node['e']['k'] === 'row') {
            if (isset($node['q'])) {
                $query = $this->select($node['q'], $scope);
                if (count($query['cols']) !== count($node['e']['items'])) {
                    throw new SqlError('subquery has too '.(count($query['cols']) > count($node['e']['items']) ? 'many' : 'few').' columns', '42601');
                }
                $left = [];
                $right = [];
                foreach (array_keys($query['cols']) as $index => $name) {
                    [$l, $r] = $this->match($this->expr($node['e']['items'][$index], $scope), new X('q.'.Db::quote($name), $query['cols'][$name]), '=');
                    [$left[], $right[]] = [$l->sql, $r->sql];
                }
                $sql = '(('.implode(', ', $left).') in '.$this->within($query, implode(', ', $right), $node['q']).')';

                return new X($node['not'] ? "(not {$sql})" : $sql, 'boolean');
            }
            $tests = array_map(fn ($item) => $item['k'] === 'row' ? $this->rows('=', $node['e']['items'], $item['items'], $scope)->sql : throw new SqlError('operator does not exist: record = value', '42883'), $node['list']);
            $sql = '('.implode(' or ', $tests).')';

            return new X($node['not'] ? "(not {$sql})" : $sql, 'boolean');
        }
        $e = $this->expr($node['e'], $scope);
        if (isset($node['q'])) {
            $query = $this->select($node['q'], $scope);
            if (count($query['cols']) !== 1) {
                throw new SqlError('subquery has too many columns', '42601');
            }
            $name = array_key_first($query['cols']);
            [$l, $r] = $this->match($e, new X('q.'.Db::quote($name), $query['cols'][$name]), '=');
            $sql = "({$l->sql} in {$this->within($query, $r->sql, $node['q'])})";

            return new X($node['not'] ? "(not {$sql})" : $sql, 'boolean');
        }
        $constant = $e->constant;
        $left = null;
        $items = [];
        foreach ($node['list'] as $item) {
            [$left, $r] = $this->match($e, $this->expr($item, $scope), '=');
            $items[] = $r->sql;
            $constant = $constant && $r->constant;
        }

        return new X("({$left->sql} ".($node['not'] ? 'not in' : 'in').' ('.implode(', ', $items).'))', 'boolean', $constant);
    }

    /** A query to compare with. It stands there as it is where it can: MariaDB shows a query in FROM nothing of what is around it. */
    private function within(array $query, string $columns, array $node): string
    {
        $plain = $columns === implode(', ', array_map(fn ($name) => 'q.'.Db::quote($name), array_keys($query['cols'])));

        return $plain && ($node['limit'] ?? null) === null && ($node['offset'] ?? null) === null ? "({$query['sql']})" : "(select {$columns} from ({$query['sql']}) as q)";
    }

    private function quantified(array $node, Scope $scope): X
    {
        $l = $this->expr($node['l'], $scope);
        $any = $node['q'] === 'any';
        if ($node['r']['k'] === 'subq') {
            $query = $node['r']['q'];
            // = any (select array_column) and = any (select row) look alike. One row each is the usual one.
            if ($any && $node['op'] === '=') {
                return $this->in(['e' => $node['l'], 'q' => $query, 'not' => false], $scope);
            }
            if (! $any && $node['op'] === '<>') {
                return $this->in(['e' => $node['l'], 'q' => $query, 'not' => true], $scope);
            }
            throw SqlError::unsupported('This comparison with every row of a query');
        }
        $r = $this->expr($node['r'], $scope);
        if ($r->literal !== null) {
            $items = Values::parseArray($r->literal) ?? throw new SqlError('malformed array literal', '22P02');
            $r = new X('', 'unknown', true, items: array_map(fn ($item) => $item === null ? new X('null', 'null', true) : new X('', 'unknown', true, literal: $item), $items));
        }
        if ($r->parts !== null && $node['op'] === '=' && $any) {
            $e = $this->as($l, 'text')->sql;
            $text = $r->parts['e'];
            $separator = $this->binds->add($r->parts['sep']);
            $list = $r->parts['drop'] === 0 ? $text : "left({$text}, char_length({$text}) - char_length(substring_index({$text}, {$separator}, -1)) - char_length({$separator}))";

            return new X("(instr({$e}, {$separator}) = 0 and instr(concat({$separator}, {$list}, {$separator}), concat({$separator}, {$e}, {$separator})) > 0)", 'boolean', $l->constant && $r->constant);
        }
        if ($r->items !== null) {
            $tests = [];
            foreach ($r->items as $item) {
                $tests[] = $this->operate($node['op'], $l, $item, $node, $scope)->sql;
            }

            return new X($tests === [] ? ($any ? '0' : '1') : '('.implode($any ? ' or ' : ' and ', $tests).')', 'boolean', $l->constant && $r->constant);
        }
        if ($r->kind() === 'array' || $r->kind() === 'json') {
            $element = $r->kind() === 'array' ? Types::element($r->type) : 'text';
            // As Postgres has it: nothing is in an empty list, and a null in the list leaves it open
            $l = $this->as($l, $element);
            $one = $this->jsonValue($this->jsonText($l));
            $contains = "case when {$r->sql} is null then null when json_length({$r->sql}) = 0 then 0 when {$l->sql} is null then null when json_contains({$r->sql}, {$one}) then 1 when json_contains({$r->sql}, 'null') then null else 0 end";
            if ($node['op'] === '=' && $any) {
                return new X("({$contains})", 'boolean', $l->constant && $r->constant);
            }
            if ($node['op'] === '<>' && ! $any) {
                return new X("(not {$contains})", 'boolean', $l->constant && $r->constant);
            }
        }
        throw SqlError::unsupported('This comparison with every item of a list');
    }

    private function arrayLiteral(array $node, Scope $scope): X
    {
        $items = array_map(fn ($item) => $this->expr($item, $scope), $node['items']);
        $type = 'text';
        foreach ($items as $item) {
            if (! in_array($item->type, ['unknown', 'null'], true)) {
                $type = $item->type;
                break;
            }
        }
        $constant = array_reduce($items, fn ($all, $item) => $all && $item->constant, true);
        $json = array_map(fn ($item) => $this->jsonOf($this->as($item, $type)), $items);

        return new X('json_array('.implode(', ', $json).')', $type.'[]', $constant, items: $items);
    }

    /** list[2:4], where both ends belong to it */
    private function slice(array $node, Scope $scope): X
    {
        $list = $this->expr($node['e'], $scope);
        if ($list->kind() !== 'array') {
            throw new SqlError("cannot subscript type {$list->type}", '42804');
        }
        $ends = [];
        foreach (['from' => '>=', 'to' => '<='] as $end => $sign) {
            if ($node[$end] !== null) {
                $x = $this->as($this->expr($node[$end], $scope), 'integer');
                $this->number($x, '[]');
                $ends[] = "n {$sign} {$x->sql}";
            }
        }
        $where = $ends === [] ? '' : ' where '.implode(' and ', $ends);
        $rows = "select group_concat(json_extract({$list->sql}, concat('$[', n - 1, ']')) order by n separator ',') from json_table({$list->sql}, '$[*]' columns (n for ordinality)) as t{$where}";

        return new X("(case when {$list->sql} is not null then ".$this->jsonValue("concat('[', coalesce(({$rows}), ''), ']')").' end)', $list->type);
    }

    private function index(array $node, Scope $scope): X
    {
        $list = $this->expr($node['e'], $scope);
        // The one list of Postgres that begins at 0
        $index = $this->expr(($node['e']['p'] ?? null) === ['tg_argv'] ? ['k' => 'bin', 'op' => '+', 'l' => $node['i'], 'r' => ['k' => 'lit', 'type' => 'int', 'v' => '1']] : $node['i'], $scope);
        if ($index->kind() === 'unknown') {
            $index = $this->as($index, 'integer');
        }
        $this->number($index, '[]');
        if ($list->parts !== null) {
            $text = $list->parts['e'];
            $separator = $this->binds->add($list->parts['sep']);
            $count = "((char_length({$text}) - char_length(replace({$text}, {$separator}, ''))) div char_length({$separator}) + 1 - {$list->parts['drop']})";

            return new X("(case when {$index->sql} between 1 and {$count} then substring_index(substring_index({$text}, {$separator}, {$index->sql}), {$separator}, -1) end)", 'text', $list->constant && $index->constant);
        }
        if ($list->kind() !== 'array') {
            throw new SqlError("cannot subscript type {$list->type}", '42804');
        }
        $element = Types::element($list->type);
        $path = "concat('$[', {$index->sql} - 1, ']')";
        $value = $this->extract($list->sql, $path, true, $list->constant && $index->constant);

        return Types::kind($element) === 'text' ? $value : $this->cast($value, $element);
    }

    private function caseWhen(array $node, Scope $scope): X
    {
        $results = [];
        $constant = true;
        $aggregate = false;
        $whens = [];
        $operand = $node['e'] === null ? null : $this->expr($node['e'], $scope);
        foreach ($node['whens'] as [$when, $then]) {
            if ($operand === null) {
                $condition = $this->as($this->expr($when, $scope), 'boolean');
            } else {
                [$l, $r] = $this->match($operand, $this->expr($when, $scope), '=');
                $condition = new X("({$l->sql} = {$r->sql})", 'boolean', $l->constant && $r->constant);
            }
            $whens[] = $condition;
            $results[] = $this->expr($then, $scope);
            $constant = $constant && $condition->constant;
            $aggregate = $aggregate || $condition->aggregate;
        }
        if ($node['else'] !== null) {
            $results[] = $this->expr($node['else'], $scope);
        }
        [$results, $type] = $this->unify($results, 'CASE');
        $sql = 'case';
        foreach ($whens as $index => $condition) {
            $sql .= " when {$condition->sql} then {$results[$index]->sql}";
        }
        if ($node['else'] !== null) {
            $sql .= ' else '.end($results)->sql;
        }
        foreach ($results as $result) {
            $constant = $constant && $result->constant;
            $aggregate = $aggregate || $result->aggregate;
        }

        return new X("({$sql} end)", $type, $constant, aggregate: $aggregate);
    }

    /** One type for several values, as COALESCE and CASE need. @param list<X> $items @return array{0:list<X>,1:string} */
    public function unify(array $items, string $where): array
    {
        $type = null;
        foreach ($items as $item) {
            if (in_array($item->type, ['unknown', 'null'], true)) {
                continue;
            }
            if ($type === null) {
                $type = $item->type;
            } elseif (Types::kind($type) !== $item->kind()) {
                $pair = [Types::kind($type), $item->kind()];
                sort($pair);
                $type = match ($pair) {
                    ['int', 'num'] => 'numeric',
                    ['date', 'ts'] => 'timestamp without time zone',
                    ['date', 'tstz'], ['ts', 'tstz'] => 'timestamp with time zone',
                    default => throw new SqlError("{$where} types {$type} and {$item->type} cannot be matched", '42804'),
                };
            } elseif (Types::base($item->type) === 'bigint') {
                $type = $item->type;
            }
        }
        $type ??= 'text';

        return [array_map(fn ($item) => $this->as($item, $type), $items), $type];
    }

    // ------------------------------------------------------------------ types

    /** The value as a type, where Postgres would do it without being asked */
    public function as(X $x, string $type): X
    {
        if ($x->type === 'null') {
            return new X('null', $type, true);
        }
        if ($x->type === 'unknown') {
            if ($type === 'interval') {
                return $this->cast($x, $type);
            }
            $value = Values::fromText($x->literal, $type, $this->catalog->enumOf($type));
            if (in_array(Types::kind($type), ['json', 'array'], true)) {
                return new X($this->jsonValue($this->binds->add($value)), $type, true, items: Types::kind($type) === 'array'
                    ? array_map(fn ($item) => $item === null ? new X('null', 'null', true) : new X('', 'unknown', true, literal: is_string($item) ? $item : Json::encode($item)), json_decode($value, true)) : null);
            }

            return new X($this->binds->add($value), $type, true);
        }
        $from = $x->kind();
        $to = Types::kind($type);
        if ($from === $to) {
            return $x;
        }
        if ($to === 'text' || ($from === 'int' && $to === 'num') || (in_array($from, ['date', 'ts', 'tstz'], true) && in_array($to, ['ts', 'tstz', 'date'], true))) {
            return $this->cast($x, $type);
        }
        if ($to === 'num' && $from === 'num') {
            return $x;
        }
        if ($from === 'text' && ($to === 'uuid' || $to === 'other') || ($from === 'uuid' && $to === 'other') || $from === 'other') {
            return new X($x->sql, $type, $x->constant, aggregate: $x->aggregate);
        }
        throw new SqlError("a value of type {$x->type} is not a {$type}", '42804', hint: 'You will need to rewrite or cast the expression.');
    }

    /** `value::type` */
    public function cast(X $x, string $type): X
    {
        $enum = $this->catalog->enumOf($type);
        $to = $enum !== null && Types::element($type) === null ? 'enum' : Types::kind($type);
        if ($x->type === 'null') {
            return new X('null', $type, true);
        }
        if ($enum !== null && $x->type !== 'unknown' && $this->catalog->enumOf($x->type) === $enum && Types::element($x->type) === null && Types::element($type) === null) {
            return $x;
        }
        if ($x->type === 'unknown') {
            if ($to === 'interval') {
                return new X('null', 'interval', true, self::parseInterval($x->literal));
            }

            return $this->as($x, $type);
        }
        if ($x->items !== null && $to === 'array') {
            $element = Types::element($type);
            $items = array_map(fn ($item) => $this->cast($item, $element), $x->items);

            return new X('json_array('.implode(', ', array_map(fn ($one) => $this->jsonOf($one), $items)).')', $type, $x->constant, items: $items);
        }
        if ($x->parts !== null && $to === 'array' && Types::kind(Types::element($type)) === 'text') {
            return $x;
        }
        $from = $x->kind();
        $sql = $x->sql;
        if ($to === 'vector' && in_array($from, ['array', 'text'], true)) {
            if (! $x->constant) {
                throw SqlError::unsupported('Making a vector of a column with something else');
            }
            [$ask, $params] = $this->binds->finish("select {$sql} as v");
            $value = $this->db->value($ask, $params);

            return $value === null ? new X('null', $type, true) : new X($this->binds->add(Values::fromText((string) $value, $type)), $type, true);
        }
        $result = match (true) {
            $to === $from && $to === 'text' => Types::size($type) !== [] ? "left({$sql}, ".Types::size($type)[0].')' : $sql,
            $to === $from && $to === 'num' => Types::size($type) !== [] ? 'cast('.$sql.' as decimal('.implode(',', Types::size($type)).'))' : $sql,
            $to === $from => $sql,
            $to === 'text' || $to === 'enum' && $from === 'text' => $to === 'enum' ? $sql : $this->asText($x),
            $to === 'int' => match ($from) {
                'num' => "cast(round({$sql}) as signed)",
                'bool' => $sql,
                'text' => "(case when {$sql} regexp '^[[:space:]]*[-+]?[0-9]{1,18}[[:space:]]*$' then cast({$sql} as signed) end)",
                'json' => "(case when {$this->bin("json_type({$sql})")} in ('INTEGER', 'UNSIGNED INTEGER') then cast(json_unquote({$sql}) as signed) when {$this->bin("json_type({$sql})")} in ('DOUBLE', 'DECIMAL') then cast(round(json_unquote({$sql})) as signed) end)",
                'interval' => throw SqlError::unsupported('Turning an interval into a number'),
                default => null,
            },
            $to === 'num' => match ($from) {
                'int' => Types::base($type) === 'numeric' ? "cast({$sql} as decimal(65,20))" : "({$sql} + 0e0)",
                'text' => "(case when {$sql} regexp '^[[:space:]]*[-+]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][-+]?[0-9]+)?[[:space:]]*$' then cast({$sql} as decimal(65,20)) end)",
                'json' => "(case when {$this->bin("json_type({$sql})")} in ('INTEGER', 'UNSIGNED INTEGER', 'DOUBLE', 'DECIMAL') then cast(json_unquote({$sql}) as decimal(65,20)) end)",
                default => null,
            },
            $to === 'bool' => match ($from) {
                'int' => "({$sql} <> 0)",
                'text' => "(case when lower(trim({$sql})) in ('t', 'true', 'y', 'yes', 'on', '1') then 1 when lower(trim({$sql})) in ('f', 'false', 'n', 'no', 'off', '0') then 0 end)",
                'json' => "(case when {$this->bin("json_unquote({$sql})")} = 'true' then 1 when {$this->bin("json_unquote({$sql})")} = 'false' then 0 end)",
                default => null,
            },
            $to === 'uuid' => $from === 'text' || $from === 'other'
                ? "(case when {$sql} regexp '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$' then lower({$sql}) end)" : null,
            $to === 'json' => match ($from) {
                'text' => "(case when json_valid({$sql}) then {$this->jsonValue($sql)} end)",
                'array' => $sql,
                default => null,
            },
            $to === 'date' => match ($from) {
                'ts', 'tstz' => "date({$sql})",
                'text' => "cast({$sql} as date)",
                default => null,
            },
            $to === 'ts' || $to === 'tstz' => match ($from) {
                'ts', 'tstz' => $sql,
                'date' => "cast({$sql} as datetime(6))",
                'text' => "(case when {$sql} regexp '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+]00(:?00)?)?)?$' then cast(replace(left({$sql}, 26), 'Z', '') as datetime(6)) end)",
                default => null,
            },
            $to === 'time' => match ($from) {
                'ts', 'tstz' => "time({$sql})",
                'text' => "cast({$sql} as time(6))",
                default => null,
            },
            $to === 'array' && $from === 'array' => $sql,
            $to === 'array' && $from === 'text' => null,
            $to === 'other' => $sql,
            default => null,
        };
        if ($result === null) {
            throw new SqlError("cannot cast type {$x->type} to {$type}", '42846');
        }

        return new X($result, $to === 'bool' ? 'boolean' : $type, $x->constant, aggregate: $x->aggregate);
    }

    private function asText(X $x): string
    {
        return match ($x->kind()) {
            'text', 'uuid', 'other' => $this->bin($x->sql),
            'int' => $this->bin("cast({$x->sql} as char)"),
            'num' => $this->bin(Types::size($x->type) === [] && Types::base($x->type) === 'numeric'
                ? "(case when instr(cast({$x->sql} as char), '.') > 0 then trim(trailing '.' from trim(trailing '0' from cast({$x->sql} as char))) else cast({$x->sql} as char) end)"
                : "cast({$x->sql} as char)"),
            'bool' => $this->bin("(case when {$x->sql} then 'true' when not {$x->sql} then 'false' end)"),
            'json', 'array' => $this->bin("cast({$x->sql} as char)"),
            'vector' => $this->bin("replace(cast({$x->sql} as char), ', ', ',')"),
            'date' => $this->bin("date_format({$x->sql}, '%Y-%m-%d')"),
            'tstz' => $this->bin("concat({$this->momentText($x->sql)}, '+00')"),
            'ts' => $this->bin($this->momentText($x->sql)),
            'time' => $this->bin("cast({$x->sql} as char)"),
            default => throw SqlError::unsupported("Writing a value of type {$x->type} as text"),
        };
    }

    private function momentText(string $sql): string
    {
        return "trim(trailing '.' from trim(trailing '0' from date_format({$sql}, '%Y-%m-%d %H:%i:%s.%f')))";
    }

    /** @return array{0:int,1:int,2:int} months, days, microseconds */
    public static function parseInterval(string $text): array
    {
        $rest = trim(strtolower($text));
        $months = 0;
        $days = 0;
        $micros = 0.0;
        $units = [
            'microsecond' => [2, 1], 'us' => [2, 1], 'millisecond' => [2, 1_000], 'msec' => [2, 1_000], 'ms' => [2, 1_000],
            'second' => [2, 1_000_000], 'sec' => [2, 1_000_000], 's' => [2, 1_000_000],
            'minute' => [2, 60_000_000], 'min' => [2, 60_000_000], 'm' => [2, 60_000_000],
            'hour' => [2, 3_600_000_000], 'hr' => [2, 3_600_000_000], 'h' => [2, 3_600_000_000],
            'day' => [1, 1], 'd' => [1, 1], 'week' => [1, 7], 'w' => [1, 7],
            'month' => [0, 1], 'mon' => [0, 1], 'year' => [0, 12], 'yr' => [0, 12], 'y' => [0, 12], 'decade' => [0, 120], 'century' => [0, 1200],
        ];
        $found = false;
        $ago = str_ends_with($rest, ' ago');
        $rest = preg_replace('/ ago$/', '', $rest);
        while ($rest !== '') {
            if (preg_match('/^([+-])?(\d+):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?\s*/', $rest, $m)) {
                $value = ((int) $m[2] * 3600 + (int) $m[3] * 60 + (float) ($m[4] ?? 0)) * 1_000_000;
                $micros += $m[1] === '-' ? -$value : $value;
            } elseif (preg_match('/^([+-]?\d+(?:\.\d+)?)\s*([a-z]+)\s*/', $rest, $m)) {
                $unit = $units[$m[2]] ?? $units[rtrim($m[2], 's')] ?? null;
                if ($unit === null) {
                    throw new SqlError("invalid input syntax for type interval: \"{$text}\"", '22007');
                }
                $value = (float) $m[1] * $unit[1];
                if ($unit[0] === 0) {
                    $months += (int) $value;
                } elseif ($unit[0] === 1) {
                    $days += (int) floor($value);
                    $micros += ($value - floor($value)) * 86_400_000_000;
                } else {
                    $micros += $value;
                }
            } elseif (preg_match('/^(\d+(?:\.\d+)?)$/', $rest, $m)) {
                $micros += (float) $m[1] * 1_000_000;
            } else {
                throw new SqlError("invalid input syntax for type interval: \"{$text}\"", '22007');
            }
            $found = true;
            $rest = ltrim(substr($rest, strlen($m[0])), ', ');
        }
        if (! $found) {
            throw new SqlError("invalid input syntax for type interval: \"{$text}\"", '22007');
        }
        $sign = $ago ? -1 : 1;

        return [$sign * $months, $sign * $days, $sign * (int) round($micros)];
    }

    // ------------------------------------------------------------------ JSON

    /** Marks text as a document, so that it goes into another one as it is and not in quotes */
    public function jsonValue(string $text): string
    {
        return $this->db->maria ? "json_compact({$text})" : "cast({$text} as json)";
    }

    /** A value as it goes into json_object() or json_array() */
    public function jsonOf(X $x): string
    {
        $x = $this->settle($x);

        return match ($x->kind()) {
            // MariaDB refuses a document made of texts that are put in order in different ways
            'text', 'uuid', 'other' => $this->db->maria ? $this->bin($x->sql) : $x->sql,
            'null', 'int' => $x->sql,
            'json', 'array' => $this->db->maria ? "json_compact({$x->sql})" : "cast({$x->sql} as json)",
            default => $this->jsonValue($this->jsonText($x)),
        };
    }

    /** A value as JSON text: a number, or text in quotes */
    public function jsonText(X $x): string
    {
        $x = $this->settle($x);
        $sql = match ($x->kind()) {
            'text', 'uuid', 'other' => "json_quote(convert({$x->sql} using utf8mb4))",
            'int' => "cast({$x->sql} as char)",
            'num' => "cast({$x->sql} as char)",
            'bool' => "(case when {$x->sql} then 'true' when not {$x->sql} then 'false' end)",
            'json', 'array', 'vector' => "cast({$x->sql} as char)",
            'null' => "'null'",
            'date' => "json_quote(date_format({$x->sql}, '%Y-%m-%d'))",
            'tstz' => "json_quote(concat(replace({$this->momentText($x->sql)}, ' ', 'T'), '+00:00'))",
            'ts' => "json_quote(replace({$this->momentText($x->sql)}, ' ', 'T'))",
            'time' => "json_quote(cast({$x->sql} as char))",
            default => throw SqlError::unsupported("Writing a value of type {$x->type} as JSON"),
        };

        return "coalesce({$this->bin($sql)}, 'null')";
    }

    // ------------------------------------------------------------------ queries

    private function scalar(array $query, Scope $scope): X
    {
        // (select auth.uid()): the brackets are there to make Postgres faster, and mean nothing here
        if ($query['k'] === 'select' && $query['from'] === [] && $query['where'] === null && count($query['items']) === 1
            && $query['group'] === [] && $query['limit'] === null && ! isset($query['with']) && $query['items'][0]['e']['k'] !== 'star') {
            $x = $this->expr($query['items'][0]['e'], $scope);
            if (! $x->aggregate) {
                return $x;
            }
        }
        $compiled = $this->select($query, $scope);
        if (count($compiled['cols']) !== 1) {
            throw new SqlError('subquery must return only one column', '42601');
        }

        return new X("({$compiled['sql']})", reset($compiled['cols']), $compiled['constant']);
    }

    /**
     * A whole query.
     *
     * @return array{sql:string,cols:array<string,string>,constant:bool}
     */
    public function select(array $query, ?Scope $outer = null): array
    {
        $scope = new Scope($outer);
        $prefix = '';
        if (isset($query['with'])) {
            // Each WITH is put in as a table of its own where it is used
            foreach ($query['with'] as $with) {
                if ($query['recursive'] ?? false) {
                    return $this->recursive($query, $outer);
                }
                if (! in_array($with['q']['k'], ['select', 'set', 'values'], true)) {
                    throw SqlError::unsupported('A change to rows inside WITH');
                }
                $inner = $this->select($with['q'], $scope);
                $columns = $this->renamed($inner['cols'], $with['columns']);
                $scope->vars['with '.$with['name']] = ['type' => 'with', 'cols' => $columns];
                $prefix .= ($prefix === '' ? 'with ' : ', ').Db::quote('w_'.$with['name']).' ('.implode(', ', array_map(Db::quote(...), array_keys($columns))).") as ({$inner['sql']})";
            }
            $outer = $scope;
        }
        if ($query['k'] === 'select' && $query['from'] === [] && count($query['items']) === 1 && ($query['items'][0]['e']['k'] ?? '') === 'func') {
            // `select f()` of a function that gives a set of values is the same as `select * from f()`
            $call = $query['items'][0]['e'];
            $function = $this->catalog->functions[($call['schema'] ?? 'public').'.'.$call['name']][0] ?? null;
            if (($function['setof'] ?? false) && $function['table'] === null && $this->catalog->rowOf($function['returns']) === null) {
                $query['from'] = [['k' => 'fromfunc', 'f' => $call, 'as' => $query['items'][0]['as'] ?? $call['name']]];
                $query['items'] = [['e' => ['k' => 'star'], 'as' => null]];
            }
        }
        $result = match ($query['k']) {
            'select' => $this->simple($query, $outer),
            'set' => $this->setOperation($query, $outer),
            'values' => $this->values($query, $outer),
            default => throw SqlError::unsupported('This kind of query here'),
        };
        if ($prefix !== '') {
            $result['sql'] = "{$prefix} {$result['sql']}";
        }

        return $result;
    }

    private function recursive(array $query, ?Scope $outer): array
    {
        $scope = new Scope($outer);
        $parts = [];
        foreach ($query['with'] as $with) {
            $name = $with['name'];
            if ($with['q']['k'] === 'set' && $with['q']['op'] === 'union') {
                $first = $this->select($with['q']['l'], $scope);
                $columns = $this->renamed($first['cols'], $with['columns']);
                $scope->vars['with '.$name] = ['type' => 'with', 'cols' => $columns];
                $second = $this->select($with['q']['r'], $scope);
                $sql = "{$first['sql']} union ".($with['q']['all'] ? 'all ' : '').$second['sql'];
            } else {
                $only = $this->select($with['q'], $scope);
                $columns = $this->renamed($only['cols'], $with['columns']);
                $scope->vars['with '.$name] = ['type' => 'with', 'cols' => $columns];
                $sql = $only['sql'];
            }
            $parts[] = Db::quote('w_'.$name).' ('.implode(', ', array_map(Db::quote(...), array_keys($columns))).") as ({$sql})";
        }
        unset($query['with'], $query['recursive']);
        $result = $this->select($query, $scope);
        $result['sql'] = 'with recursive '.implode(', ', $parts).' '.$result['sql'];

        return $result;
    }

    /** @return array<string,string> */
    private function renamed(array $columns, ?array $names): array
    {
        if ($names === null) {
            return $columns;
        }
        $types = array_values($columns);
        $keys = array_keys($columns);
        $result = [];
        foreach ($types as $index => $type) {
            $result[$names[$index] ?? $keys[$index]] = $type;
        }

        return $result;
    }

    /** `select unnest(list)`: what gives several rows moves to FROM, where MySQL can have it */
    private function spread(array $query): array
    {
        if ($query['group'] !== [] || $query['having'] !== null || ! is_array($query['items'])) {
            return $query;
        }
        foreach ($query['items'] as $index => $item) {
            // Casts and the like may stand around it
            for ($path = [], $at = $item['e']; in_array($at['k'] ?? '', ['cast'], true); $at = $at['e']) {
                $path[] = 'e';
            }
            if (($at['k'] ?? '') !== 'func' || ! (new Builtins($this))->givesRows($at)) {
                continue;
            }
            $query['from'][] = ['k' => 'fromfunc', 'f' => $at, 'as' => "~f{$index}", 'columns' => ['~v']];
            $node = &$query['items'][$index]['e'];
            foreach ($path as $step) {
                $node = &$node[$step];
            }
            $node = ['k' => 'col', 'p' => ["~f{$index}", '~v']];
            unset($node);
            $query['items'][$index]['as'] ??= $at['name'];
        }

        return $query;
    }

    private function simple(array $query, ?Scope $outer): array
    {
        $query = $this->spread($query);
        $scope = new Scope($outer);
        $from = [];
        $only = count($query['from']) === 1 && $query['from'][0]['k'] === 'table' && ! isset($query['from'][0]['columns']) ? $query['from'][0] : null;
        $locked = null;
        if ($only !== null && isset($query['lock'])) {
            // Rows are locked in the table itself, so what the caller may see goes into the conditions
            [$from[0], $locked] = $this->lockable($only, $scope) ?? [$this->from($only, $scope), null];
        } else {
            foreach ($query['from'] as $item) {
                $from[] = $this->from($item, $scope);
            }
        }
        $table = $only === null ? null : $this->plainTable($only, $scope);
        if ($table !== null) {
            $scope->tables[$only['as'] ?? $only['name']]['solid'] = array_keys(array_filter($table['columns'], fn ($column) => ! $column['nullable']));
        }
        if (isset($query['distinct_on'])) {
            return $this->distinctOn($query, $outer);
        }
        [$items, $columns, $constant] = $this->items($query['items'], $scope);
        if ($items === []) {
            // Rows without any column, as in "select from"
            $items = ['1'];
        }
        $sql = 'select '.($query['distinct'] ? 'distinct ' : '').implode(', ', $items === [] ? ['1'] : $items);
        if ($from !== []) {
            $sql .= ' from '.implode(', ', $from);
        }
        $where = array_filter([$query['where'] === null ? null : $this->condition($query['where'], $scope), $locked], fn ($test) => $test !== null && $test !== '');
        if ($where !== []) {
            $sql .= ($from === [] ? ' from dual' : '').' where '.implode(' and ', $where);
        }
        if ($query['group'] !== []) {
            $sql .= ' group by '.implode(', ', array_map(fn ($node) => $this->position($node, $columns, $scope)->sql, $query['group']));
        }
        if ($query['having'] !== null) {
            $sql .= ' having '.$this->condition($query['having'], $scope);
        }
        if ($query['distinct'] && $query['order'] !== []) {
            // MySQL sorts distinct rows only by what is in the answer
            $outside = new Scope($outer);
            $outside->table('u', $columns);
            foreach ($columns as $name => $type) {
                $outside->outputs[$name] = new X('u.'.Db::quote($name), $type);
            }
            $order = array_map(function ($item) use ($columns, $query) {
                foreach ($query['items'] as $index => $wanted) {
                    if ($wanted['e'] === $item['e'] && count($columns) === count($query['items'])) {
                        $item['e'] = ['k' => 'col', 'p' => [array_keys($columns)[$index]]];
                    }
                }

                return $item;
            }, $query['order']);
            $sql = "select * from ({$sql}) as u".$this->tail(['order' => $order] + $query, $outside, $columns);

            return ['sql' => $sql, 'cols' => $columns, 'constant' => false];
        }
        $sql .= $this->tail($query, $scope, $columns);
        if (isset($query['lock'])) {
            $sql .= $query['lock'] === 'update' ? ' for update' : ' lock in share mode';
            if (! empty($query['skip'])) {
                $sql .= version_compare($this->db->version, $this->db->maria ? '10.6' : '8.0.1', '>=') ? ' skip locked' : throw SqlError::unsupported('SKIP LOCKED');
            }
        }

        return ['sql' => $sql, 'cols' => $columns, 'constant' => $constant && $from === []];
    }

    /** ORDER BY 1 and ORDER BY name can mean a column of the answer */
    private function position(array $node, array $columns, Scope $scope): X
    {
        if ($node['k'] === 'lit' && $node['type'] === 'int') {
            $name = array_keys($columns)[(int) $node['v'] - 1] ?? throw new SqlError("position {$node['v']} is not in select list", '42P10');

            return $scope->outputs[$name];
        }
        if ($node['k'] === 'col' && count($node['p']) === 1 && isset($scope->outputs[$node['p'][0]])) {
            return $scope->outputs[$node['p'][0]];
        }

        return $this->expr($node, $scope);
    }

    private function tail(array $query, Scope $scope, array $columns): string
    {
        $sql = '';
        if ($query['order'] !== []) {
            $sql .= ' order by '.$this->order($query['order'], $scope, $columns);
        }
        if ($query['limit'] !== null || $query['offset'] !== null) {
            $limit = $query['limit'] === null ? '18446744073709551615' : $this->count($query['limit'], $scope);
            $sql .= " limit {$limit}";
            if ($query['offset'] !== null) {
                $sql .= ' offset '.$this->count($query['offset'], $scope);
            }
        }

        return $sql;
    }

    private function count(array $node, Scope $scope): string
    {
        if ($node['k'] === 'lit' && $node['type'] === 'int') {
            return (string) (int) $node['v'];
        }
        $x = $this->as($this->expr($node, $scope), 'bigint');
        if (! $x->constant) {
            throw SqlError::unsupported('A LIMIT that is worked out');
        }
        // MySQL takes only a plain number here
        [$sql, $params] = $this->binds->finish("select {$x->sql}");
        $value = $this->db->value($sql, $params);

        return $value === null ? '18446744073709551615' : (string) max(0, (int) $value);
    }

    public function order(array $order, Scope $scope, array $columns = []): string
    {
        $parts = [];
        foreach ($order as $item) {
            $x = $columns === [] ? $this->expr($item['e'], $scope) : $this->position($item['e'], $columns, $scope);
            array_push($parts, ...$this->orderBy($x, $item['desc'], $item['nulls']));
        }

        return implode(', ', $parts);
    }

    /** Nulls come last going up and first going down, as in Postgres. @return list<string> */
    public function orderBy(X $x, bool $desc, ?string $nulls): array
    {
        $direction = $desc ? 'desc' : 'asc';
        $first = $nulls === null ? $desc : $nulls === 'first';
        $solid = $x->solid;
        $x = $this->settle($x);
        $parts = [];
        // MySQL's own order is nulls first going up and last going down
        if ($first === $desc && ! $solid) {
            $parts[] = "({$x->sql} is null) ".($first ? 'desc' : 'asc');
        }
        if ($x->kind() === 'text' && Types::base($x->type) !== 'citext' && ! $x->plain) {
            $parts[] = '('.(str_starts_with($x->sql, "\x01") ? "cast({$x->sql} as char character set utf8mb4)" : $x->sql).") collate utf8mb4_unicode_ci {$direction}";
        }
        $parts[] = "{$x->sql} {$direction}";

        return $parts;
    }

    /** @return array{0:list<string>,1:array<string,string>,2:bool} */
    private function items(array $list, Scope $scope): array
    {
        $items = [];
        $columns = [];
        $constant = true;
        foreach ($list as $item) {
            if ($item['e']['k'] === 'star') {
                $constant = false;
                $tables = isset($item['e']['table'])
                    ? [$item['e']['table'] => $scope->tables[$item['e']['table']] ?? throw new SqlError("missing FROM-clause entry for table \"{$item['e']['table']}\"", '42P01')]
                    : $scope->tables;
                if ($tables === []) {
                    throw new SqlError('SELECT * with no tables specified is not valid', '42601');
                }
                foreach ($tables as $source) {
                    foreach ($source['cols'] as $name => $type) {
                        self::open($type);
                        $key = $this->free($columns, $name);
                        $items[] = $source['sql'].'.'.Db::quote($name).' as '.Db::quote($key);
                        $columns[$key] = $type;
                        $scope->outputs[$key] = new X($source['sql'].'.'.Db::quote($name), $type);
                    }
                }

                continue;
            }
            $x = $this->settle($this->expr($item['e'], $scope));
            if ($x->interval !== null) {
                throw SqlError::unsupported('An interval as a column of the answer');
            }
            if ($x->parts !== null) {
                throw SqlError::unsupported('A list cut from text as a column of the answer');
            }
            $key = $this->free($columns, $item['as'] ?? self::nameOf($item['e']));
            $items[] = "{$x->sql} as ".Db::quote($key);
            $columns[$key] = $x->type === 'null' ? 'text' : $x->type;
            $constant = $constant && $x->constant;
            $x->constant && $x->kind() === 'vector' && $this->loose[] = $x;
            $scope->outputs[$key] = $x;
        }

        return [$items, $columns, $constant];
    }

    private function free(array $taken, string $name): string
    {
        $key = $name;
        for ($n = 1; isset($taken[$key]); $n++) {
            $key = "{$name}_{$n}";
        }

        return $key;
    }

    private static function nameOf(array $node): string
    {
        return match ($node['k']) {
            'col' => end($node['p']),
            'func' => $node['name'],
            'cast' => $node['e']['k'] === 'lit' ? preg_replace('/\W.*/', '', $node['type']) : self::nameOf($node['e']),
            'collate' => self::nameOf($node['e']),
            'case' => $node['else'] !== null && ! in_array($name = self::nameOf($node['else']), ['?column?', 'case'], true) ? $name : 'case',
            'exists' => 'exists',
            'array', 'arrayq' => 'array',
            'subq' => isset($node['q']['items'][0]) ? ($node['q']['items'][0]['as'] ?? self::nameOf($node['q']['items'][0]['e'])) : '?column?',
            default => '?column?',
        };
    }

    /** DISTINCT ON keeps the first row of each group: rows are numbered in their group, and number 1 stays */
    private function distinctOn(array $query, ?Scope $outer): array
    {
        $scope = new Scope($outer);
        $from = array_map(fn ($item) => $this->from($item, $scope), $query['from']);
        [$items, $columns] = $this->items($query['items'], $scope);
        $partition = implode(', ', array_map(fn ($node) => $this->position($node, $columns, $scope)->sql, $query['distinct_on']));
        $order = $query['order'] === [] ? '' : ' order by '.$this->order($query['order'], $scope, $columns);
        $items[] = "row_number() over (partition by {$partition}{$order}) as \"__n\"";
        if ($order !== '') {
            $items[] = 'row_number() over ('.ltrim($order).') as "__o"';
        }
        $sql = 'select '.implode(', ', $items).' from '.implode(', ', $from);
        if ($query['where'] !== null) {
            $sql .= ' where '.$this->condition($query['where'], $scope);
        }
        $names = implode(', ', array_map(fn ($name) => 'd.'.Db::quote($name), array_keys($columns)));
        $sql = "select {$names} from ({$sql}) as d where d.\"__n\" = 1".($order === '' ? '' : ' order by d."__o"');
        $sql .= $this->tail(['order' => []] + $query, $scope, []);

        return ['sql' => $sql, 'cols' => $columns, 'constant' => false];
    }

    private function setOperation(array $query, ?Scope $outer): array
    {
        $left = $this->select($query['l'], $outer);
        $right = $this->select($query['r'], $outer);
        if (count($left['cols']) !== count($right['cols'])) {
            throw new SqlError('each '.strtoupper($query['op']).' query must have the same number of columns', '42601');
        }
        $columns = [];
        $types = array_values($right['cols']);
        foreach (array_keys($left['cols']) as $index => $name) {
            $a = $left['cols'][$name];
            $b = $types[$index];
            if (Types::kind($a) !== Types::kind($b) && ! in_array(Types::kind($a), ['int', 'num'], true)) {
                throw new SqlError(strtoupper($query['op'])." types {$a} and {$b} cannot be matched", '42804');
            }
            $columns[$name] = Types::kind($b) === 'num' ? $b : $a;
        }
        $sql = "select * from ({$left['sql']}) as l {$query['op']} ".($query['all'] ? 'all ' : '')."select * from ({$right['sql']}) as r";
        $scope = new Scope($outer);
        if ($query['order'] !== [] || $query['limit'] !== null || $query['offset'] !== null) {
            $scope->table('u', $columns);
            $sql = "select * from ({$sql}) as u".$this->tail($query, $scope, []);
        }

        return ['sql' => $sql, 'cols' => $columns, 'constant' => $left['constant'] && $right['constant']];
    }

    private function values(array $query, ?Scope $outer): array
    {
        $scope = new Scope($outer);
        $rows = array_map(fn ($row) => array_map(fn ($node) => $this->expr($node, $scope), $row), $query['rows']);
        $columns = [];
        foreach (array_keys($rows[0]) as $index) {
            [$items, $type] = $this->unify(array_map(fn ($row) => $row[$index] ?? throw new SqlError('VALUES lists must all be the same length', '42601'), $rows), 'VALUES');
            foreach ($items as $number => $item) {
                $rows[$number][$index] = $item;
            }
            $columns['column'.($index + 1)] = $type;
        }
        $names = array_keys($columns);
        $sql = implode(' union all ', array_map(
            fn ($row) => 'select '.implode(', ', array_map(fn ($x, $name) => "{$x->sql} as ".Db::quote($name), $row, $names)),
            $rows,
        ));

        return ['sql' => $sql, 'cols' => $columns, 'constant' => true];
    }

    /** Rows PHP already has, as a query. @param list<array> $rows @param array<string,string> $types */
    public function rowsSql(array $rows, array $types): string
    {
        $names = array_keys($types);
        if ($rows === []) {
            return 'select '.implode(', ', array_map(fn ($name) => 'null as '.Db::quote($name), $names)).' from dual where 1 = 0';
        }
        $list = [];
        foreach ($rows as $row) {
            $list[] = 'select '.implode(', ', array_map(function ($name) use ($row, $types) {
                $value = $row[$name] ?? null;
                $sql = $value === null ? 'null' : $this->binds->add($value);

                return (match (Types::kind($types[$name])) {
                    'num' => "cast({$sql} as decimal(65,20))",
                    'int', 'bool' => "cast({$sql} as signed)",
                    'ts', 'tstz' => "cast({$sql} as datetime(6))",
                    'date' => "cast({$sql} as date)",
                    'json', 'array' => $value === null ? 'null' : $this->jsonValue($sql),
                    'text', 'uuid', 'other' => "cast({$sql} as char character set utf8mb4)",
                    default => $sql,
                }).' as '.Db::quote($name);
            }, $names));
        }

        return implode(' union all ', $list);
    }

    // ------------------------------------------------------------------ FROM

    public function from(array $item, Scope $scope): string
    {
        switch ($item['k']) {
            case 'table':
                return $this->fromTable($item, $scope);
            case 'sub':
                if ($item['lateral'] && $this->db->maria) {
                    throw SqlError::unsupported('LATERAL');
                }
                $query = $this->select($item['q'], $item['lateral'] ? $scope : $scope->parent);
                $alias = $item['as'] ?? 'subquery';
                $columns = $this->renamed($query['cols'], $item['columns'] ?? null);
                $as = $this->claim($scope, $alias, $columns);
                $sql = $query['sql'];
                if (isset($item['columns'])) {
                    $sql = 'select '.implode(', ', array_map(fn ($old, $new) => Db::quote($old).' as '.Db::quote($new), array_keys($query['cols']), array_keys($columns)))." from ({$sql}) as r";
                }

                return ($item['lateral'] ? 'lateral ' : '')."({$sql}) as ".$as;
            case 'join':
                $left = $this->from($item['l'], $scope);
                $right = $this->from($item['r'], $scope);
                if ($item['type'] === 'cross') {
                    return "{$left} cross join {$right}";
                }
                if (isset($item['using'])) {
                    $aliases = array_keys($scope->tables);
                    $last = $scope->tables[end($aliases)];
                    $tests = [];
                    foreach ($item['using'] as $column) {
                        foreach ($aliases as $alias) {
                            if (isset($scope->tables[$alias]['cols'][$column])) {
                                $tests[] = $scope->tables[$alias]['sql'].'.'.Db::quote($column).' = '.$last['sql'].'.'.Db::quote($column);
                                break;
                            }
                        }
                        // The column is there once, from the left side
                        unset($scope->tables[end($aliases)]['cols'][$column]);
                    }
                    $on = implode(' and ', $tests);
                } else {
                    $on = $this->condition($item['on'], $scope);
                }

                return "({$left} {$item['type']} join {$right} on {$on})";
            case 'fromfunc':
                $before = $scope->tables;
                $sql = (new Builtins($this))->table($item, $scope);
                foreach (array_diff_key($scope->tables, $before) as $made) {
                    $this->given($made['cols']);
                }

                return $sql;
        }
        throw SqlError::unsupported('This source of rows');
    }

    /**
     * Gives a table in FROM its name. @return string the name it has in the translated SQL, quoted
     * @param array<string,string> $columns
     */
    public function claim(Scope $scope, string $alias, array $columns): string
    {
        if (isset($scope->tables[$alias])) {
            throw new SqlError("table name \"{$alias}\" specified more than once", '42712');
        }
        // MySQL may take "A" and "a" for the same name
        for ($n = 1, $name = $alias; isset($this->taken[mb_strtolower($name)]); $n++) {
            $name = "{$alias}~{$n}";
        }
        $scope->table($alias, $columns, Db::quote($name));

        return Db::quote($name);
    }

    /** @var array<string,true> names in the translated SQL that a table within it may not take */
    private array $taken = [];

    /**
     * Compiles SQL that was written without knowledge of the query it is put into: a policy, or the
     * body of a function. A table in it may have the name of one around it, but must not stand in its way.
     *
     * @param  list<string>  $around  the SQL that it is given from outside, with the names used there
     */
    public function apart(array $around, callable $work): mixed
    {
        $before = $this->taken;
        preg_match_all('/"((?:[^"]|"")+)"\s*\./', implode(' ', $around), $names);
        foreach ($names[1] as $name) {
            $this->taken[mb_strtolower(str_replace('""', '"', $name))] = true;
        }
        try {
            return $work();
        } finally {
            $this->taken = $before;
        }
    }

    /** @var array<string,array{0:string,1:string,2:?int,3:?string}> the columns with vectors that the query reads, for Near */
    public array $vectors = [];

    /** @var list<X> vectors written out in the query */
    public array $loose = [];

    /** Whether rows with vectors come from somewhere else than a table */
    public bool $unsure = false;

    /** @var array<string,array<string,array<int,?float>>> what Near has counted for this query */
    public array $distances = [];

    /** Takes note of rows that come from a function or a change @param array<string,string> $columns */
    public function given(array $columns): void
    {
        $this->unsure = $this->unsure || array_filter($columns, fn ($type) => Types::kind($type) === 'vector') !== [];
    }

    /** The table that a name in FROM stands for, unless it is a view or the result of a WITH */
    private function plainTable(array $item, Scope $scope): ?array
    {
        for ($at = $scope; $at !== null; $at = $at->parent) {
            if ($item['schema'] === null && isset($at->vars['with '.$item['name']])) {
                return null;
            }
        }
        $table = $this->catalog->find($item['schema'], $item['name']);

        return $table === null || $table['kind'] !== 'table' ? null : $table;
    }

    /** A table whose rows a query locks, and the condition that leaves the rows the caller may see and change @return ?array{0:string,1:?string} */
    private function lockable(array $item, Scope $scope): ?array
    {
        $table = $this->plainTable($item, $scope);
        if ($table === null) {
            return null;
        }
        $this->source($table);
        $key = $table['schema'].'.'.$table['name'];
        if ($this->enforce && $this->catalog->grantedColumns($key, $this->caller->role, 'update') === []) {
            throw new SqlError("permission denied for table {$table['name']}", '42501');
        }
        $alias = $item['as'] ?? $item['name'];
        $tests = array_filter([$this->policy($table, 'select', $alias), $this->policy($table, 'update', $alias)], fn ($test) => $test !== null);
        $as = $this->claim($scope, $alias, $this->close($table, array_map(fn ($column) => $column['type'], $table['columns'])));

        return [Db::quote($table['phys']).' as '.$as, $tests === [] ? null : implode(' and ', $tests)];
    }

    private function fromTable(array $item, Scope $scope): string
    {
        $alias = $item['as'] ?? $item['name'];
        if ($item['schema'] === null) {
            for ($at = $scope; $at !== null; $at = $at->parent) {
                if (isset($at->vars['with '.$item['name']]['rows'])) {
                    // It ran before, because it changes something
                    $with = $at->vars['with '.$item['name']];
                    $as = $this->claim($scope, $alias, $with['cols']);
                    $this->given($with['cols']);

                    return '('.$this->rowsSql($with['rows'], $with['cols']).') as '.$as;
                }
                if (isset($at->vars['with '.$item['name']])) {
                    $as = $this->claim($scope, $alias, $at->vars['with '.$item['name']]['cols']);

                    return Db::quote('w_'.$item['name']).' as '.$as;
                }
            }
        }
        if ($this->db->only !== null && ! $this->inView && ! in_array(($item['schema'] ?? 'public').'.'.$item['name'], $this->db->only, true)) {
            throw new SqlError('permission denied for table '.($item['schema'] ?? 'public').'.'.$item['name'], '42501');
        }
        if ($item['schema'] === 'vault' && $item['name'] === 'decrypted_secrets') {
            if (($this->enforce && ! $this->caller->isService()) || $this->secrets === null) {
                throw new SqlError('permission denied for view decrypted_secrets', '42501');
            }
            $columns = ['id' => 'uuid', 'name' => 'text', 'description' => 'text', 'secret' => 'text', 'decrypted_secret' => 'text', 'created_at' => 'timestamp with time zone', 'updated_at' => 'timestamp with time zone'];
            $as = $this->claim($scope, $alias, $columns);

            return '('.$this->rowsSql(($this->secrets)(), $columns).') as '.$as;
        }
        if (in_array($item['schema'], ['information_schema', 'pg_catalog'], true) || ($item['schema'] === null && str_starts_with($item['name'], 'pg_'))) {
            [$sql, $columns] = (new Mirror($this))->table($item['name']);
            $as = $this->claim($scope, $alias, $columns);

            return "({$sql}) as ".$as;
        }
        $table = $this->catalog->find($item['schema'], $item['name']);
        if ($table === null) {
            throw new SqlError('relation "'.($item['schema'] === null ? '' : $item['schema'].'.').$item['name'].'" does not exist', '42P01');
        }
        $columns = $this->close($table, array_map(fn ($column) => $column['type'], $table['columns']));
        $sql = $this->source($table);
        if (isset($item['columns'])) {
            $renamed = $this->renamed($columns, $item['columns']);
            $sql = '(select '.implode(', ', array_map(fn ($old, $new) => Db::quote($old).' as '.Db::quote($new), array_keys($columns), array_keys($renamed)))." from {$sql} as r)";
            $columns = $renamed;
        }
        $as = $this->claim($scope, $alias, $columns);
        if ($table['kind'] === 'table' && ! isset($item['columns']) && ! $this->db->veiled) {
            $scope->tables[$alias]['keys'] = Near::keys($table);
        }

        return "{$sql} as ".$as;
    }

    /** What stands for a table in FROM: the table itself, or only the rows and rights the caller has */
    public function source(array $table): string
    {
        $key = $table['schema'].'.'.$table['name'];
        if ($this->enforce && $this->catalog->grantedColumns($key, $this->caller->role, 'select') === []) {
            throw new SqlError('permission denied for '.($table['kind'] === 'view' ? 'view' : 'table')." {$table['name']}", '42501');
        }
        foreach ($table['kind'] === 'view' || ! $this->db->mysql ? [] : $table['columns'] as $name => $column) {
            if (Types::kind($column['type']) === 'vector') {
                $this->vectors["{$table['phys']}.{$name}"] = [$table['phys'], $name, Types::size($column['type'])[0] ?? null, Near::keys($table)[$name] ?? null];
            }
        }
        if ($table['kind'] === 'view') {
            [$was, $this->inView] = [$this->inView, true];
            try {
                return '('.$this->select(Parser::statement($table['sql']))['sql'].')';
            } finally {
                $this->inView = $was;
            }
        }
        $condition = $this->policy($table, 'select', 'p');
        $phys = Db::quote($table['phys']);
        if ($this->db->veiled && ($hidden = Veil::of($table)) !== []) {
            $list = array_map(fn ($name) => in_array($name, $hidden, true) ? 'case when 1 = 0 then v.'.Db::quote($name).' end as '.Db::quote($name) : 'v.'.Db::quote($name), array_keys($table['columns']));
            $phys = '(select '.implode(', ', $list)." from {$phys} as v)";
        }

        return $condition === null ? $phys : "(select p.* from {$phys} as p where {$condition})";
    }
}
