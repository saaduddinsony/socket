<?php

namespace Socket\Core\Sql;

use Socket\Core\Db\Db;
use Socket\Core\Schema\Values;
use Socket\Core\Support\Json;
use Socket\Core\Support\Uuid;

/** Postgres's own functions, and Supabase's auth, storage and realtime helpers, in MySQL. */
final class Builtins
{
    public function __construct(private Compiler $c) {}

    public function call(array $node, Scope $scope): X
    {
        $schema = $node['schema'];
        $name = $node['name'];
        if (isset($node['over'])) {
            return $this->window($node, $scope);
        }
        if ($schema === null || $schema === 'pg_catalog') {
            $aggregate = $this->aggregate($node, $scope);
            if ($aggregate !== null) {
                return $aggregate;
            }
        }
        $own = $this->c->catalog->functions[($schema ?? 'public').'.'.$name] ?? null;
        $args = array_map(fn ($arg) => $this->c->expr($arg, $scope), $node['args']);
        if ($own !== null) {
            return $this->own($own, $args, $node, $scope);
        }
        if ($name === 'make_interval') {
            return $this->makeInterval($node['args'], $node['named'] ?? [], $scope);
        }
        $distance = in_array($schema, [null, 'public', 'extensions'], true) && count($args) === 2 ? Near::named($name === 'inner_product' ? 'negative_inner_product' : $name) : null;
        if ($distance !== null) {
            $x = Near::of($this->c, $distance, $args[0], $args[1], ['l' => $node['args'][0], 'r' => $node['args'][1]], $scope);

            return $name === 'inner_product' ? new X("(-{$x->sql})", $x->type, $x->constant) : $x;
        }
        $constant = array_reduce($args, fn ($all, $x) => $all && $x->constant, true);
        $aggregate = array_reduce($args, fn ($any, $x) => $any || $x->aggregate, false);
        $full = ($schema === null || in_array($schema, ['pg_catalog', 'extensions', 'public'], true) ? '' : $schema.'.').$name;
        $x = $this->plain($full, $args, $constant);
        if ($x === null) {
            throw new SqlError("function {$full}(".implode(', ', array_map(fn ($a) => $a->type, $args)).') does not exist', '42883',
                hint: 'No function matches the given name and argument types. You might need to add explicit type casts.');
        }
        $x->aggregate = $aggregate;

        return $x;
    }

    // ------------------------------------------------------------------ the person's own functions

    /** @param list<X> $args */
    private function own(array $overloads, array $args, array $node, Scope $scope): X
    {
        $function = self::pick($overloads, count($args), array_keys($node['named'] ?? []), count($overloads) < 2 ? [] : [...$args, ...array_values(array_map(fn ($arg) => $this->c->expr($arg, $scope), $node['named'] ?? []))]);
        if ($function === null) {
            throw new SqlError("function {$node['name']} does not exist with these arguments", '42883');
        }
        $this->mayCall($function);
        if (($function['off'] ?? null) !== null) {
            throw new Unsupported("The function {$node['name']} is kept but does not run here: {$function['off']}");
        }
        $inputs = array_values(array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out'));
        $values = [];
        foreach ($inputs as $index => $input) {
            if (isset($args[$index])) {
                $x = $args[$index];
            } elseif (isset($node['named'][$input['name']])) {
                $x = $this->c->expr($node['named'][$input['name']], $scope);
            } elseif ($input['default'] !== null) {
                $x = $this->c->expr(Parser::expression($input['default']), new Scope);
            } else {
                throw new SqlError("function {$node['name']} needs a value for {$input['name']}", '42883');
            }
            $values[] = $this->c->as($x, $input['type']);
        }
        // A function that is one query becomes part of the query around it
        $inline = $this->inline($function, $values);
        if ($inline !== null) {
            return $inline;
        }
        foreach ($values as $value) {
            if (! $value->constant) {
                throw SqlError::unsupported("Calling {$node['name']} once for each row");
            }
        }
        if ($this->c->callFunction === null) {
            throw SqlError::unsupported("Calling {$node['name']} here");
        }

        return ($this->c->callFunction)($function, $values);
    }

    private function mayCall(array $function): void
    {
        if ($this->c->db->only !== null) {
            throw new SqlError("permission denied for function {$function['name']}", '42501');
        }
        $caller = $this->c->caller;
        if ($this->c->enforce && ! $caller->isService() && array_intersect([$caller->role, 'public'], $function['grants'] ?? []) === []) {
            throw new SqlError("permission denied for function {$function['name']}", '42501');
        }
    }

    /** @param list<X> $values the given values by place, then those by name, to tell functions of one name apart */
    public static function pick(array $overloads, int $given, array $named = [], array $values = []): ?array
    {
        $fit = [];
        foreach ($overloads as $function) {
            $inputs = array_values(array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out'));
            $needed = 0;
            $names = [];
            foreach ($inputs as $index => $input) {
                $names[] = $input['name'];
                if ($index >= $given && $input['default'] === null && ! in_array($input['name'], $named, true)) {
                    $needed++;
                }
            }
            if ($needed === 0 && $given + count($named) <= count($inputs) && array_diff($named, $names) === []) {
                $fit[] = [$function, $inputs];
            }
        }
        if (count($fit) < 2 || $values === []) {
            return $fit[0][0] ?? null;
        }
        $best = null;
        $most = -1;
        foreach ($fit as [$function, $inputs]) {
            $score = 0;
            foreach ($values as $index => $x) {
                $type = $index < $given ? $inputs[$index]['type'] : array_column($inputs, 'type', 'name')[$named[$index - $given]];
                if ($x->type === 'unknown' || $x->type === 'null') {
                    continue;
                }
                if (($x->kind() === 'array') !== (Types::kind($type) === 'array')) {
                    continue 2;
                }
                $score += Types::kind($type) === $x->kind() ? 2 : 0;
            }
            if ($score > $most) {
                [$best, $most] = [$function, $score];
            }
        }

        return $best;
    }

    /** @param list<array> $args @param array<string,array> $named */
    private function makeInterval(array $args, array $named, Scope $scope): X
    {
        $units = ['years' => [12, 0, 0], 'months' => [1, 0, 0], 'weeks' => [0, 7, 0], 'days' => [0, 1, 0], 'hours' => [0, 0, 3_600_000_000], 'mins' => [0, 0, 60_000_000], 'secs' => [0, 0, 1_000_000]];
        foreach ($args as $index => $arg) {
            $named[array_keys($units)[$index] ?? throw new SqlError('function make_interval does not take so many arguments', '42883')] = $arg;
        }
        $sum = [0, 0, 0];
        $moving = [];
        foreach ($named as $unit => $arg) {
            $size = $units[$unit] ?? throw new SqlError("function make_interval({$unit} => ...) does not exist", '42883');
            if ($arg['k'] === 'lit' && is_numeric($arg['v'])) {
                $sum = array_map(fn ($a, $b) => $a + (int) round($b * (float) $arg['v']), $sum, $size);
            } else {
                $moving[] = [$this->c->as($this->c->expr($arg, $scope), 'double precision'), $size];
            }
        }
        if ($moving === []) {
            return new X('null', 'interval', true, $sum);
        }
        if (count($moving) === 1 && $sum === [0, 0, 0]) {
            return new X('null', 'interval', $moving[0][0]->constant, [...$moving[0][1], $moving[0][0]->sql]);
        }
        $parts = [];
        foreach ([...$moving, [new X('1', 'integer', true), $sum]] as [$x, $size]) {
            if ($size[0] !== 0) {
                throw SqlError::unsupported('An interval of months and something else, of changing length');
            }
            $parts[] = '('.$x->sql.' * '.($size[1] * 86_400_000_000 + $size[2]).')';
        }

        return new X('null', 'interval', false, [0, 0, 1, '('.implode(' + ', $parts).')']);
    }

    /** @param list<X> $values */
    private function inline(array $function, array $values): ?X
    {
        if ($function['setof'] || $function['returns'] === 'void' || $function['returns'] === 'trigger') {
            return null;
        }
        if ($function['language'] === 'sql') {
            try {
                $query = Parser::statement(trim($function['body']));
            } catch (SqlError) {
                return null;
            }
        } elseif ($function['language'] === 'plpgsql' && isset($function['inline'])) {
            $query = ['k' => 'select', 'distinct' => false, 'items' => [['e' => $function['inline'], 'as' => null]],
                'from' => [], 'where' => null, 'group' => [], 'having' => null, 'order' => [], 'limit' => null, 'offset' => null];
        } else {
            return null;
        }
        if (! in_array($query['k'], ['select', 'set', 'values'], true) || isset($query['into'])) {
            return null;
        }
        $scope = new Scope;
        $index = 0;
        foreach ($function['args'] as $arg) {
            if ($arg['mode'] === 'out') {
                return null;
            }
            $x = $values[$index++];
            $var = ['type' => $x->type === 'null' ? $arg['type'] : $x->type, 'sql' => $x->sql, 'constant' => $x->constant];
            if ($arg['name'] !== null) {
                $scope->vars[$arg['name']] = $var;
            }
            $scope->vars['$'.$index] = $var;
        }
        [$scope->function, $scope->own] = [$function['name'], $scope->vars];
        $before = $this->c->enforce;
        if ($function['definer']) {
            $this->c->enforce = false;
        }
        try {
            if ($query['k'] === 'select' && $query['from'] === [] && $query['where'] === null && count($query['items']) === 1 && $query['group'] === []) {
                $x = $this->c->apart(array_column($scope->vars, 'sql'), fn () => $this->c->expr($query['items'][0]['e'], $scope));
                if (! $x->aggregate) {
                    return $this->c->cast($x, $function['returns']);
                }
            }
            if (isset($query['limit']) === false && $query['k'] === 'select') {
                $query['limit'] = ['k' => 'lit', 'type' => 'int', 'v' => '1'];
            }
            $compiled = $this->c->apart(array_column($scope->vars, 'sql'), fn () => $this->c->select($query, $scope));
            if (count($compiled['cols']) !== 1) {
                return null;
            }

            return $this->c->cast(new X("({$compiled['sql']})", reset($compiled['cols']), $compiled['constant']), $function['returns']);
        } finally {
            $this->c->enforce = $before;
        }
    }

    // ------------------------------------------------------------------ aggregates and windows

    private function aggregate(array $node, Scope $scope): ?X
    {
        $name = $node['name'];
        $known = ['count', 'sum', 'avg', 'min', 'max', 'bool_and', 'bool_or', 'every', 'array_agg', 'json_agg', 'jsonb_agg', 'string_agg', 'json_object_agg', 'jsonb_object_agg', 'stddev', 'variance'];
        if (! in_array($name, $known, true)) {
            return null;
        }
        $filter = isset($node['filter']) ? $this->c->condition($node['filter'], $scope) : null;
        $keep = fn (string $sql) => $filter === null ? $sql : "case when {$filter} then {$sql} end";
        $distinct = ! empty($node['distinct']) ? 'distinct ' : '';
        if (! empty($node['star'])) {
            return new X($filter === null ? 'count(*)' : 'count('.$keep('1').')', 'bigint', aggregate: true);
        }
        $args = array_map(fn ($arg) => $this->c->settle($this->c->expr($arg, $scope)), $node['args']);
        $x = $args[0] ?? throw new SqlError("function {$name}() does not exist", '42883');
        $order = isset($node['order']) ? ' order by '.$this->c->order($node['order'], $scope) : '';
        switch ($name) {
            case 'count':
                return new X("count({$distinct}{$keep($x->sql)})", 'bigint', aggregate: true);
            case 'sum':
            case 'avg':
                $this->c->number($x, $name);
                $type = Types::base($x->type) === 'double precision' ? $x->type : ($name === 'sum' && Types::kind($x->type) === 'int' && Types::base($x->type) !== 'bigint' ? 'bigint' : 'numeric');

                return new X("{$name}({$distinct}{$keep($x->sql)})", $type, aggregate: true);
            case 'stddev':
            case 'variance':
                $this->c->number($x, $name);

                return new X(($name === 'stddev' ? 'stddev_samp' : 'var_samp')."({$keep($x->sql)})", 'double precision', aggregate: true);
            case 'min':
            case 'max':
                return new X("{$name}({$keep($x->sql)})", $x->type, aggregate: true);
            case 'bool_and':
            case 'every':
            case 'bool_or':
                return new X(($name === 'bool_or' ? 'max' : 'min')."({$keep($this->c->as($x, 'boolean')->sql)})", 'boolean', aggregate: true);
            case 'string_agg':
                $separator = $node['args'][1]['v'] ?? throw SqlError::unsupported('string_agg with a separator that changes');

                return new X("group_concat({$distinct}{$keep($this->c->as($x, 'text')->sql)}{$order} separator {$this->c->db->literal((string) $separator)})", 'text', aggregate: true);
            case 'array_agg':
            case 'json_agg':
            case 'jsonb_agg':
                if ($filter !== null) {
                    // Rows the filter leaves out must not come back as nulls: group_concat skips them
                    $item = "case when {$filter} then {$this->c->jsonText($x)} end";
                } else {
                    $item = $this->c->jsonText($x);
                }
                $list = "group_concat({$distinct}{$item}{$order} separator ',')";
                $type = $name === 'array_agg' ? $x->type.'[]' : 'jsonb';

                return new X("(case when {$list} is null then null else {$this->c->jsonValue("concat('[', {$list}, ']')")} end)", $type, aggregate: true);
            case 'json_object_agg':
            case 'jsonb_object_agg':
                $pair = "concat({$this->c->bin("json_quote({$this->c->as($args[0], 'text')->sql})")}, ':', {$this->c->jsonText($args[1])})";
                $list = "group_concat({$keep($pair)}{$order} separator ',')";

                return new X("(case when {$list} is null then null else {$this->c->jsonValue("concat('{', {$list}, '}')")} end)", 'jsonb', aggregate: true);
        }

        return null;
    }

    private function window(array $node, Scope $scope): X
    {
        $over = [];
        if ($node['over']['partition'] !== []) {
            $over[] = 'partition by '.implode(', ', array_map(fn ($e) => $this->c->expr($e, $scope)->sql, $node['over']['partition']));
        }
        if ($node['over']['order'] !== []) {
            $over[] = 'order by '.$this->c->order($node['over']['order'], $scope);
        }
        $over = ' over ('.implode(' ', $over).')';
        $args = array_map(fn ($arg) => $this->c->settle($this->c->expr($arg, $scope)), $node['args']);
        $type = match ($node['name']) {
            'row_number', 'rank', 'dense_rank', 'ntile', 'count' => 'bigint',
            'percent_rank', 'cume_dist' => 'double precision',
            'lag', 'lead', 'first_value', 'last_value', 'min', 'max' => $args[0]->type,
            'sum', 'avg' => 'numeric',
            default => throw SqlError::unsupported("The window function {$node['name']}"),
        };
        $list = ! empty($node['star']) ? '*' : implode(', ', array_map(fn ($x) => $x->sql, $args));

        return new X("{$node['name']}({$list}){$over}", $type);
    }

    // ------------------------------------------------------------------ plain functions

    /** @param list<X> $a */
    private function plain(string $name, array $a, bool $constant): ?X
    {
        $c = $this->c;
        $text = fn (int $i) => $c->as($a[$i], 'text')->sql;
        $int = fn (int $i) => $c->as($a[$i], 'integer')->sql;
        $make = fn (string $sql, string $type) => new X($sql, $type, $constant);
        $n = count($a);
        if ($n === 0) {
            switch ($name) {
                case 'auth.uid':
                    return $c->value($c->caller->id(), 'uuid');
                case 'auth.role':
                    return $c->value($c->caller->role, 'text');
                case 'auth.email':
                    return $c->value($c->caller->claims['email'] ?? null, 'text');
                case 'auth.jwt':
                    return $c->value(Json::encode((object) $c->caller->claims), 'jsonb');
                case 'realtime.topic':
                    return $c->value($c->caller->settings['realtime.topic'] ?? null, 'text');
                case 'now':
                case 'transaction_timestamp':
                case 'statement_timestamp':
                    return $c->value($c->now(), 'timestamp with time zone');
                case 'clock_timestamp':
                    return $c->value(\Socket\Core\Support\Time::now(), 'timestamp with time zone');
                case 'localtimestamp':
                    return $c->value($c->now(), 'timestamp without time zone');
                case 'current_date':
                    return $c->value(substr($c->now(), 0, 10), 'date');
                case 'current_time':
                    return $c->value(substr($c->now(), 11), 'time without time zone');
                case 'gen_random_uuid':
                case 'uuid_generate_v4':
                    // One for each row, so it is left to the database
                    return new X(version_compare($c->db->version, $c->db->maria ? '10.10' : '5.6', '>=')
                        ? "lower(insert(insert(insert(insert(insert(insert(hex(random_bytes(16)), 13, 1, '4'), 17, 1, '8'), 21, 0, '-'), 17, 0, '-'), 13, 0, '-'), 9, 0, '-'))"
                        : 'uuid()', 'uuid');
                case 'random':
                    return new X('rand()', 'double precision');
                case 'pi':
                    return $make('pi()', 'double precision');
                case 'current_user':
                case 'session_user':
                    return $c->value($c->enforce ? $c->caller->role : 'postgres', 'text');
                case 'current_schema':
                    return $c->value('public', 'text');
                case 'current_database':
                    return $c->value('postgres', 'text');
                case 'version':
                    return $c->value(($c->db->maria ? 'MariaDB ' : 'MySQL ').$c->db->version.' (Socket)', 'text');
                case 'txid_current':
                    return new X('connection_id()', 'bigint', true);
            }

            return null;
        }
        switch ($name) {
            case 'current_setting':
                return $this->setting($a);
            case 'coalesce':
                [$items, $type] = $c->unify($a, 'COALESCE');

                return $make('coalesce('.implode(', ', array_map(fn ($x) => $x->sql, $items)).')', $type);
            case 'nullif':
                [$l, $r] = $c->match($a[0], $a[1], '=');

                return $make("nullif({$l->sql}, {$r->sql})", $l->type);
            case 'greatest':
            case 'least':
                [$items, $type] = $c->unify($a, strtoupper($name));
                $sql = array_shift($items)->sql;
                foreach ($items as $item) {
                    $sql = "{$name}(coalesce({$sql}, {$item->sql}), coalesce({$item->sql}, {$sql}))";
                }

                return $make($sql, $type);
            case 'lower':
            case 'upper':
                return $make("{$name}({$text(0)})", 'text');
            case 'initcap':
                throw SqlError::unsupported('initcap()');
            case 'length':
            case 'char_length':
            case 'character_length':
                return $make("char_length({$text(0)})", 'integer');
            case 'octet_length':
                return $make("length({$a[0]->sql})", 'integer');
            case 'btrim':
            case 'ltrim':
            case 'rtrim':
                $side = ['btrim' => 'both', 'ltrim' => 'leading', 'rtrim' => 'trailing'][$name];
                if ($n === 1) {
                    return $make("trim({$side} ' ' from {$text(0)})", 'text');
                }
                if (mb_strlen($a[1]->literal ?? '..') !== 1) {
                    throw SqlError::unsupported('trim() with several characters');
                }

                return $make("trim({$side} {$text(1)} from {$text(0)})", 'text');
            case 'substring':
            case 'substr':
                if ($n === 2 && $a[1]->type === 'unknown' && ! ctype_digit($a[1]->literal)) {
                    return $make("regexp_substr({$text(0)}, {$text(1)})", 'text');
                }

                return $make("substring({$text(0)}, {$int(1)}".($n > 2 ? ", {$int(2)}" : '').')', 'text');
            case 'left':
            case 'right':
                if (($a[1]->literal ?? '') !== '' && str_starts_with($a[1]->literal, '-')) {
                    throw SqlError::unsupported("{$name}() with a number below zero");
                }

                return $make("{$name}({$text(0)}, {$int(1)})", 'text');
            case 'lpad':
            case 'rpad':
                return $make("{$name}({$text(0)}, {$int(1)}, ".($n > 2 ? $text(2) : "' '").')', 'text');
            case 'replace':
                return $make("replace({$text(0)}, {$text(1)}, {$text(2)})", 'text');
            case 'reverse':
                return $make("reverse({$text(0)})", 'text');
            case 'repeat':
                return $make("repeat({$text(0)}, {$int(1)})", 'text');
            case 'strpos':
                return $make("locate({$text(1)}, {$text(0)})", 'integer');
            case 'starts_with':
                return $make("(left({$text(0)}, char_length({$text(1)})) = {$text(1)})", 'boolean');
            case 'concat':
                return $make('concat('.implode(', ', array_map(fn ($i) => "coalesce({$text($i)}, '')", array_keys($a))).')', 'text');
            case 'quote_ident':
                return $make(self::quotedName($text(0)), 'text');
            case 'quote_literal':
                return $make("concat('''', replace({$text(0)}, '''', ''''''), '''')", 'text');
            case 'quote_nullable':
                return $make("(case when {$text(0)} is null then 'NULL' else concat('''', replace({$text(0)}, '''', ''''''), '''') end)", 'text');
            case 'format':
                return $this->format($a, $text);
            case 'concat_ws':
                return $make('concat_ws('.implode(', ', array_map(fn ($i) => $text($i), array_keys($a))).')', 'text');
            case 'vector_dims':
                return $a[0]->kind() === 'vector' ? $make("json_length({$a[0]->sql})", 'integer') : null;
            case 'md5':
                return $make("md5({$text(0)})", 'text');
            case 'regexp_replace':
                $flags = $n > 3 ? ($a[3]->literal ?? throw SqlError::unsupported('regexp_replace with changing flags')) : '';
                $pattern = str_contains($flags, 'i') ? "concat('(?i)', {$text(1)})" : $text(1);
                if (! str_contains($flags, 'g') && $c->db->maria) {
                    throw SqlError::unsupported('regexp_replace without the "g" flag');
                }
                $with = $c->db->maria ? $text(2) : "regexp_replace({$text(2)}, '[\\\\\\\\]([0-9])', '\$1')";

                return $make("regexp_replace({$text(0)}, {$pattern}, {$with}".(str_contains($flags, 'g') ? '' : ', 1, 1').')', 'text');
            case 'split_part':
                $separator = $text(1);
                $count = "((char_length({$text(0)}) - char_length(replace({$text(0)}, {$separator}, ''))) div char_length({$separator}) + 1)";

                return $make("(case when {$int(2)} between 1 and {$count} then substring_index(substring_index({$text(0)}, {$separator}, {$int(2)}), {$separator}, -1) when {$text(0)} is not null then '' end)", 'text');
            case 'string_to_array':
                if ($a[1]->literal === null || $a[1]->literal === '') {
                    throw SqlError::unsupported('string_to_array with a separator that changes');
                }

                return new X('', 'text[]', $constant, parts: ['e' => $text(0), 'sep' => $a[1]->literal, 'drop' => 0]);
            case 'storage.foldername':
                return new X('', 'text[]', $constant, parts: ['e' => $text(0), 'sep' => '/', 'drop' => 1]);
            case 'storage.filename':
                return $make("substring_index({$text(0)}, '/', -1)", 'text');
            case 'storage.extension':
                return $make("substring_index(substring_index({$text(0)}, '/', -1), '.', -1)", 'text');
            case 'abs':
            case 'ceil':
            case 'ceiling':
            case 'floor':
            case 'sign':
                $c->number($a[0], $name);

                return $make("{$name}({$a[0]->sql})", $a[0]->type);
            case 'round':
            case 'trunc':
                $c->number($a[0], $name);
                $function = $name === 'trunc' ? 'truncate' : 'round';

                return $make("{$function}({$a[0]->sql}, ".($n > 1 ? $int(1) : '0').')', $a[0]->type);
            case 'sqrt':
            case 'exp':
            case 'ln':
            case 'radians':
            case 'degrees':
            case 'sin':
            case 'cos':
            case 'tan':
            case 'asin':
            case 'acos':
            case 'atan':
                $c->number($a[0], $name);

                return $make("{$name}({$a[0]->sql})", 'double precision');
            case 'atan2':
                return $make("atan2({$a[0]->sql}, {$a[1]->sql})", 'double precision');
            case 'log':
                return $make('log10('.$a[0]->sql.')', 'double precision');
            case 'power':
            case 'pow':
                return $make("pow({$a[0]->sql}, {$a[1]->sql})", 'double precision');
            case 'mod':
                return $make("mod({$a[0]->sql}, {$a[1]->sql})", $a[0]->type);
            case 'array_ndims':
                return $make("(case when json_length({$a[0]->sql}) = 0 then null when json_type(json_extract({$a[0]->sql}, '$[0]')) = 'ARRAY' then 2 else 1 end)", 'integer');
            case 'array_cat':
                return $c->operate('||', $a[0], $a[1], [], new Scope);
            case 'array_length':
                return $this->length($a[0], $constant, true);
            case 'cardinality':
            case 'jsonb_array_length':
            case 'json_array_length':
                return $this->length($a[0], $constant, false);
            case 'array_append':
                return $make("json_array_append({$a[0]->sql}, '$', {$c->jsonOf($c->as($a[1], Types::element($a[0]->type) ?? 'text'))})", $a[0]->type);
            case 'array_position':
                throw SqlError::unsupported('array_position()');
            case 'array_to_string':
                throw SqlError::unsupported('array_to_string()');
            case 'to_json':
            case 'to_jsonb':
            case 'row_to_json':
                return $make($a[0]->kind() === 'json' ? $a[0]->sql : $c->jsonValue($c->jsonText($a[0])), 'jsonb');
            case 'json_build_object':
            case 'jsonb_build_object':
                if ($n % 2 !== 0) {
                    throw new SqlError('argument list must have even number of elements', '22023');
                }
                $pairs = [];
                for ($i = 0; $i < $n; $i += 2) {
                    $pairs[] = $text($i).', '.$c->jsonOf($a[$i + 1]);
                }

                return $make('json_object('.implode(', ', $pairs).')', 'jsonb');
            case 'json_build_array':
            case 'jsonb_build_array':
                return $make('json_array('.implode(', ', array_map(fn ($one) => $c->jsonOf($one), $a)).')', 'jsonb');
            case 'json_typeof':
            case 'jsonb_typeof':
                return $make("(case {$c->bin("json_type({$a[0]->sql})")} when 'OBJECT' then 'object' when 'ARRAY' then 'array' when 'STRING' then 'string' when 'BOOLEAN' then 'boolean' when 'NULL' then 'null' else 'number' end)", 'text');
            case 'jsonb_set':
                $path = $c->binds->add('$'.implode('', array_map(fn ($one) => $c->pathStep($one), $c->steps($a[1]))));

                return $make("json_set({$c->as($a[0], 'jsonb')->sql}, {$path}, {$c->jsonOf($c->as($a[2], 'jsonb'))})", 'jsonb');
            case 'jsonb_extract_path_text':
            case 'json_extract_path_text':
            case 'jsonb_extract_path':
            case 'json_extract_path':
                $steps = array_map(fn ($x) => $x->literal ?? throw SqlError::unsupported('A JSON path that is worked out for each row'), array_slice($a, 1));

                return $c->extract($a[0]->sql, $c->binds->add('$'.implode('', array_map(fn ($one) => $c->pathStep($one), $steps))), str_ends_with($name, 'text'), $constant);
            case 'date_trunc':
                return $this->trunc($a, $constant);
            case 'date_part':
                return $this->part($a, $constant);
            case 'to_char':
                return $this->toChar($a, $constant);
            case 'to_timestamp':
                if ($n === 1) {
                    return $make("date_add('1970-01-01 00:00:00.000000', interval round(({$a[0]->sql}) * 1000000) microsecond)", 'timestamp with time zone');
                }
                throw SqlError::unsupported('to_timestamp() with a format');
            case 'make_interval':
            case 'age':
                throw SqlError::unsupported("{$name}()");
            case 'timezone':
                if (in_array(strtoupper($a[0]->literal ?? ''), ['UTC', 'GMT', 'Z'], true)) {
                    return $make($a[1]->sql, $a[1]->kind() === 'tstz' ? 'timestamp without time zone' : 'timestamp with time zone');
                }
                throw SqlError::unsupported('AT TIME ZONE with a zone other than UTC');
            case 'encode':
                if (($a[1]->literal ?? '') === 'hex') {
                    return $make("lower(hex({$a[0]->sql}))", 'text');
                }
                if (($a[1]->literal ?? '') === 'base64') {
                    return $make("to_base64({$a[0]->sql})", 'text');
                }

                return null;
            case 'gen_random_bytes':
                if (! $a[0]->constant) {
                    return null;
                }
                $size = max(1, min(1024, (int) ($c->db->value(...$c->binds->finish("select {$a[0]->sql}")))));

                return new X("unhex({$c->binds->add(bin2hex(random_bytes($size)))})", 'bytea', true);
            case 'digest':
                $algorithm = strtolower($a[1]->literal ?? '');

                return match ($algorithm) {
                    'sha256', 'sha512' => $make('unhex(sha2('.$a[0]->sql.', '.substr($algorithm, 3).'))', 'bytea'),
                    'md5' => $make('unhex(md5('.$a[0]->sql.'))', 'bytea'),
                    'sha1' => $make('unhex(sha1('.$a[0]->sql.'))', 'bytea'),
                    default => null,
                };
            case 'crypt':
            case 'gen_salt':
                throw SqlError::unsupported("{$name}(). Passwords belong in Socket's sign-in");
            case 'to_tsvector':
            case 'to_tsquery':
            case 'plainto_tsquery':
            case 'websearch_to_tsquery':
            case 'phraseto_tsquery':
                $source = $a[$n - 1];

                $language = $n > 1 ? strtolower((string) $a[0]->literal) : 'english';

                return new X($c->as($source, 'text')->sql, $name === 'to_tsvector' ? 'tsvector' : "{$name} {$language}", $constant, literal: $source->literal);
            case 'has_table_privilege':
            case 'has_schema_privilege':
                throw SqlError::unsupported("{$name}()");
            case 'pg_get_serial_sequence':
                return $c->value(($a[0]->literal ?? '').'.'.($a[1]->literal ?? ''), 'text');
        }

        return null;
    }

    private function length(X $x, bool $constant, bool $nullWhenEmpty): X
    {
        if ($x->parts !== null) {
            $separator = $this->c->binds->add($x->parts['sep']);
            $sql = "((char_length({$x->parts['e']}) - char_length(replace({$x->parts['e']}, {$separator}, ''))) div char_length({$separator}) + 1 - {$x->parts['drop']})";
        } elseif (in_array($x->kind(), ['array', 'json'], true)) {
            $sql = "json_length({$x->sql})";
        } else {
            throw new SqlError("function array_length({$x->type}) does not exist", '42883');
        }

        return new X($nullWhenEmpty ? "nullif({$sql}, 0)" : $sql, 'integer', $constant);
    }

    private static function quotedName(string $value): string
    {
        return "(case when {$value} regexp '^[a-z_][a-z0-9_$]*$' then {$value} else concat('\"', replace({$value}, '\"', '\"\"'), '\"') end)";
    }

    /** @param list<X> $a */
    private function format(array $a, \Closure $text): X
    {
        $pattern = $a[0]->literal ?? throw SqlError::unsupported('format() with a pattern that changes');
        $next = 1;
        $parts = [];
        foreach (preg_split('/(%(?:\d+\$)?[-]?\d*[sIL%])/', $pattern, -1, PREG_SPLIT_DELIM_CAPTURE | PREG_SPLIT_NO_EMPTY) as $part) {
            if ($part[0] !== '%' || $part === '%%' || ! preg_match('/^%(?:(\d+)\$)?(-?\d*)([sIL])$/', $part, $m)) {
                if ($part[0] === '%' && $part !== '%%') {
                    throw new SqlError('unrecognized format() type specifier', '22023');
                }
                $parts[] = $this->c->binds->add($part === '%%' ? '%' : $part);

                continue;
            }
            if ($m[2] !== '') {
                throw SqlError::unsupported('format() with a width');
            }
            $index = $m[1] !== '' ? (int) $m[1] : $next;
            $next = $index + 1;
            isset($a[$index]) || throw new SqlError('too few arguments for format()', '22023');
            $value = $text($index);
            $parts[] = match ($m[3]) {
                's' => "coalesce({$value}, '')",
                'I' => self::quotedName($value),
                'L' => "(case when {$value} is null then 'NULL' else concat('''', replace({$value}, '''', ''''''), '''') end)",
            };
        }

        return new X($parts === [] ? "''" : 'concat('.implode(', ', $parts).')', 'text', array_filter($a, fn ($x) => ! $x->constant) === []);
    }

    /** current_setting('request.jwt.claims', true) and its relatives */
    private function setting(array $a): X
    {
        $name = $a[0]->literal ?? throw SqlError::unsupported('current_setting() with a name that changes');
        $caller = $this->c->caller;
        $value = match (true) {
            $name === 'request.jwt.claims' => Json::encode((object) $caller->claims),
            $name === 'role', $name === 'request.jwt.claim.role' => $caller->role,
            str_starts_with($name, 'request.jwt.claim.') => $caller->claims[substr($name, 18)] ?? null,
            default => $caller->live[$name] ?? $caller->settings[$name] ?? null,
        };
        if (is_array($value)) {
            $value = Json::encode($value);
        }

        return $this->c->value($value === null ? null : (string) $value, 'text');
    }

    // ------------------------------------------------------------------ time

    private function moment(X $x): X
    {
        return in_array($x->kind(), ['ts', 'tstz', 'date'], true) ? $x : $this->c->as($x, 'timestamp with time zone');
    }

    private function trunc(array $a, bool $constant): X
    {
        $unit = strtolower($a[0]->literal ?? throw SqlError::unsupported('date_trunc() with a unit that changes'));
        $x = $this->moment($a[1]);
        $format = match ($unit) {
            'second' => '%Y-%m-%d %H:%i:%s', 'minute' => '%Y-%m-%d %H:%i:00', 'hour' => '%Y-%m-%d %H:00:00',
            'day' => '%Y-%m-%d 00:00:00', 'month' => '%Y-%m-01 00:00:00', 'year' => '%Y-01-01 00:00:00',
            'week', 'quarter' => null,
            default => throw SqlError::unsupported("date_trunc('{$unit}')"),
        };
        $sql = match (true) {
            $format !== null => "cast(date_format({$x->sql}, '{$format}') as datetime(6))",
            $unit === 'week' => "cast(date_sub(date({$x->sql}), interval weekday({$x->sql}) day) as datetime(6))",
            default => "cast(date_add(date_format({$x->sql}, '%Y-01-01'), interval (quarter({$x->sql}) - 1) * 3 month) as datetime(6))",
        };

        return new X($sql, $x->kind() === 'date' ? 'timestamp with time zone' : $x->type, $constant);
    }

    private function part(array $a, bool $constant): X
    {
        $unit = strtolower($a[0]->literal ?? throw SqlError::unsupported('extract() with a unit that changes'));
        if ($a[1]->type === 'interval') {
            if ($a[1]->interval !== null) {
                throw SqlError::unsupported('extract() from an interval written out');
            }
            if ($unit !== 'epoch') {
                throw SqlError::unsupported("extract({$unit}) from an interval");
            }

            return new X("({$a[1]->sql} / 1000000)", 'numeric', $constant);
        }
        $x = $this->moment($a[1])->sql;
        $sql = match ($unit) {
            'epoch' => "(timestampdiff(microsecond, '1970-01-01 00:00:00', {$x}) / 1000000)",
            'year', 'month', 'day', 'hour', 'minute', 'quarter' => "{$unit}({$x})",
            'second' => "(second({$x}) + microsecond({$x}) / 1000000)",
            'dow' => "(dayofweek({$x}) - 1)",
            'isodow' => "(weekday({$x}) + 1)",
            'doy' => "dayofyear({$x})",
            'week' => "weekofyear({$x})",
            default => throw SqlError::unsupported("extract({$unit})"),
        };

        return new X($sql, 'numeric', $constant);
    }

    private function toChar(array $a, bool $constant): X
    {
        $pattern = $a[1]->literal ?? throw SqlError::unsupported('to_char() with a format that changes');
        $x = $this->moment($a[0]);
        // What date_format() of MySQL has. The rest is put together from other functions.
        $codes = [
            'YYYY' => '%Y', 'IYYY' => '%x', 'YY' => '%y', 'MM' => '%m', 'Mon' => '%b', 'DDD' => '%j', 'DD' => '%d', 'Dy' => '%a', 'IW' => '%v',
            'HH24' => '%H', 'HH12' => '%h', 'HH' => '%h', 'MI' => '%i', 'SS' => '%s', 'US' => '%f', 'AM' => '%p', 'PM' => '%p',
            'FMMonth' => '%M', 'FMDay' => '%W', 'FMDD' => '%e', 'FMMM' => '%c', 'FMHH24' => '%k', 'FMHH12' => '%l', 'FMHH' => '%l',
        ];
        $part = fn (string $code) => "date_format({$x->sql}, '{$code}')";
        $others = [
            'MS' => "left({$part('%f')}, 3)", 'Month' => "rpad({$part('%M')}, 9, ' ')", 'Day' => "rpad({$part('%W')}, 9, ' ')", 'MONTH' => "rpad(upper({$part('%M')}), 9, ' ')", 'DAY' => "rpad(upper({$part('%W')}), 9, ' ')",
            'month' => "rpad(lower({$part('%M')}), 9, ' ')", 'day' => "rpad(lower({$part('%W')}), 9, ' ')", 'FMMONTH' => "upper({$part('%M')})", 'FMDAY' => "upper({$part('%W')})", 'MON' => "upper({$part('%b')})", 'mon' => "lower({$part('%b')})",
            'DY' => "upper({$part('%a')})", 'dy' => "lower({$part('%a')})", 'am' => "lower({$part('%p')})", 'pm' => "lower({$part('%p')})", 'Q' => "quarter({$x->sql})", 'ID' => "(weekday({$x->sql}) + 1)", 'D' => "dayofweek({$x->sql})",
            'TZ' => $x->kind() === 'tstz' ? "'UTC'" : "''", 'OF' => $x->kind() === 'tstz' ? "'+00'" : "''",
        ];
        $names = [...array_keys($codes), ...array_keys($others)];
        usort($names, fn ($one, $other) => strlen($other) <=> strlen($one));
        $list = [];
        $format = '';
        $rest = $pattern;
        $flush = function () use (&$list, &$format, $x) {
            if ($format !== '') {
                $list[] = "date_format({$x->sql}, {$this->c->binds->add($format)})";
                $format = '';
            }
        };
        while ($rest !== '') {
            foreach ($names as $code) {
                if (str_starts_with($rest, $code)) {
                    if (isset($codes[$code])) {
                        $format .= $codes[$code];
                    } else {
                        $flush();
                        $list[] = $others[$code];
                    }
                    $rest = substr($rest, strlen($code));

                    continue 2;
                }
            }
            if (preg_match('/^"([^"]*)"/', $rest, $m)) {
                $format .= str_replace('%', '%%', $m[1]);
                $rest = substr($rest, strlen($m[0]));

                continue;
            }
            // Postgres reads "TH" as the end of "4th"
            if (ctype_alpha($rest[0]) && ! preg_match('/^(?:Z|T(?!H))/', $rest)) {
                throw SqlError::unsupported("to_char() with the format {$pattern}");
            }
            $format .= $rest[0] === '%' ? '%%' : $rest[0];
            $rest = substr($rest, 1);
        }
        $flush();

        return new X(count($list) === 1 && str_starts_with($list[0], 'date_format') ? $list[0] : 'concat('.implode(', ', $list ?: ["''"]).')', 'text', $constant);
    }

    // ------------------------------------------------------------------ text search

    private const SMALL_WORDS = ['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'with'];

    /**
     * Text search. MySQL has no word stems of Postgres's kind, so a word is looked for by its
     * beginning, without the usual English endings.
     */
    public static function textSearch(Compiler $c, X $l, X $r): X
    {
        [$kind, $language] = array_pad(explode(' ', $r->type, 2), 2, 'english');
        if ($r->type === 'unknown') {
            $kind = 'to_tsquery';
        }
        $text = $r->literal;
        if ($text === null || ! in_array($kind, ['to_tsquery', 'plainto_tsquery', 'phraseto_tsquery', 'websearch_to_tsquery'], true)) {
            throw SqlError::unsupported('A text search for words that come from the database');
        }
        $source = $l->type === 'tsvector' ? $l->sql : $c->as($l, 'text')->sql;
        $has = function (string $word) use ($c, $source, $language): ?string {
            $words = preg_split('/[^\p{L}\p{N}]+/u', mb_strtolower($word), -1, PREG_SPLIT_NO_EMPTY);
            if ($language === 'english') {
                $words = array_values(array_diff($words, self::SMALL_WORDS));
                $words = array_map(fn ($one) => mb_strlen($one) > 4 ? preg_replace('/(ies|ing|ed|es|s|y|e)$/u', '', $one) : (mb_strlen($one) > 3 ? preg_replace('/s$/u', '', $one) : $one), $words);
            }
            if ($words === []) {
                return null;
            }
            $end = $language === 'english' ? '[[:alnum:]]*' : '';

            return "(lower({$source}) regexp ".$c->binds->add('(^|[^[:alnum:]])'.implode("{$end}[^[:alnum:]]+", $words).($end === '' ? '($|[^[:alnum:]])' : '')).')';
        };
        $join = fn (array $tests, string $with) => ($tests = array_filter($tests, fn ($test) => $test !== null)) === [] ? null : '('.implode(" {$with} ", $tests).')';
        if ($kind === 'plainto_tsquery') {
            $sql = $join(array_map($has, preg_split('/\s+/', $text, -1, PREG_SPLIT_NO_EMPTY)), 'and');
        } elseif ($kind === 'phraseto_tsquery') {
            $sql = $has($text);
        } elseif ($kind === 'websearch_to_tsquery') {
            preg_match_all('/(-?)"([^"]*)"|(-?)(\S+)/', $text, $found, PREG_SET_ORDER);
            $groups = [[]];
            foreach ($found as $match) {
                $word = $match[4] ?? $match[2];
                if (strtolower($word) === 'or' && isset($match[4])) {
                    $groups[] = [];

                    continue;
                }
                $test = $has($word);
                $not = ($match[1] ?? '') === '-' || ($match[3] ?? '') === '-';
                $groups[count($groups) - 1][] = $test === null ? null : ($not ? "(not {$test})" : $test);
            }
            $sql = $join(array_map(fn ($tests) => $join($tests, 'and'), $groups), 'or');
        } else {
            preg_match_all("/'(?:[^']|'')*'(?::[*A-D]+)?|<->|<\\d+>|[&|!()]|[^\\s&|!()<]+/", $text, $found);
            $tokens = $found[0];
            $at = 0;
            $one = $all = $any = null;
            $one = function () use (&$tokens, &$at, &$any, $has, &$one): ?string {
                $token = $tokens[$at++] ?? throw new SqlError('syntax error in tsquery', '42601');
                if ($token === '!') {
                    $test = $one();

                    return $test === null ? null : "(not {$test})";
                }
                if ($token === '(') {
                    $test = $any();
                    if (($tokens[$at++] ?? '') !== ')') {
                        throw new SqlError('syntax error in tsquery', '42601');
                    }

                    return $test;
                }
                if (in_array($token, ['&', '|', ')'], true) || str_starts_with($token, '<')) {
                    throw new SqlError('syntax error in tsquery', '42601');
                }
                while (preg_match('/^<(-|\d+)>$/', $tokens[$at] ?? '')) {
                    $token .= ' '.($tokens[$at + 1] ?? '');
                    $at += 2;
                }

                return $has(preg_replace('/:[*A-Da-d]+(?=\s|$)/', '', str_replace("'", '', $token)));
            };
            $all = function () use (&$tokens, &$at, &$one, $join): ?string {
                $tests = [$one()];
                while (($tokens[$at] ?? '') === '&') {
                    $at++;
                    $tests[] = $one();
                }

                return $join($tests, 'and');
            };
            $any = function () use (&$tokens, &$at, &$all, $join): ?string {
                $tests = [$all()];
                while (($tokens[$at] ?? '') === '|') {
                    $at++;
                    $tests[] = $all();
                }

                return $join($tests, 'or');
            };
            $sql = $tokens === [] ? null : $any();
            if ($at < count($tokens)) {
                throw new SqlError("syntax error in tsquery: \"{$text}\"", '42601');
            }
        }

        // A question of small words only finds nothing, as in Postgres
        return new X($sql ?? 'false', 'boolean', $l->constant);
    }

    // ------------------------------------------------------------------ functions that give rows

    /** Whether a function gives any number of rows with one value each */
    public function givesRows(array $call): bool
    {
        $own = $this->c->catalog->functions[($call['schema'] ?? 'public').'.'.$call['name']] ?? null;
        if ($own !== null) {
            return array_filter($own, fn ($function) => $function['setof'] && $function['table'] === null && $this->c->catalog->rowOf($function['returns']) === null) !== [];
        }

        return in_array($call['name'], ['unnest', 'generate_series', 'jsonb_array_elements', 'json_array_elements', 'jsonb_array_elements_text', 'json_array_elements_text'], true);
    }

    public function table(array $item, Scope $scope): string
    {
        $call = $item['f'];
        $alias = $item['as'] ?? $call['name'];
        $name = $call['name'];
        $own = $this->c->catalog->functions[($call['schema'] ?? 'public').'.'.$name] ?? null;
        if ($own !== null) {
            return $this->ownTable($own, $call, $item, $alias, $scope);
        }
        if (in_array($name, ['jsonb_populate_recordset', 'json_populate_recordset', 'jsonb_populate_record', 'json_populate_record', 'jsonb_to_recordset', 'json_to_recordset', 'jsonb_to_record', 'json_to_record'], true)) {
            return $this->fromJson($name, $call, $item, $alias, $scope);
        }
        $args = array_map(fn ($arg) => $this->c->expr($arg, $scope), $call['args']);
        $column = $item['columns'][0] ?? $item['as'] ?? $name;
        switch ($name) {
            case 'generate_series':
                [$from, $to] = [$this->c->as($args[0], $args[0]->type === 'unknown' ? 'integer' : $args[0]->type), $args[1]];
                if ($from->kind() !== 'int') {
                    return $this->series($call['args'], $from, $alias, $column, $scope);
                }
                $step = isset($args[2]) ? $args[2]->sql : '1';
                $down = ($call['args'][2]['k'] ?? '') === 'lit' && str_starts_with((string) $call['args'][2]['v'], '-') ? '>=' : '<=';
                $as = $this->c->claim($scope, $alias, [$column => $from->type]);
                $name = Db::quote($column);

                return "(with recursive \"~s\" (n) as (select {$from->sql} union all select n + {$step} from \"~s\" where n + {$step} {$down} {$to->sql}) select n as {$name} from \"~s\" where n {$down} {$to->sql}) as ".$as;
            case 'unnest':
            case 'jsonb_array_elements':
            case 'json_array_elements':
            case 'jsonb_array_elements_text':
            case 'json_array_elements_text':
                $list = $args[0];
                if (version_compare($this->c->db->version, $this->c->db->maria ? '10.6' : '8.0.4', '<')) {
                    throw SqlError::unsupported("{$name}()");
                }
                $element = $name === 'unnest' ? (Types::element($list->type) ?? 'text') : (str_ends_with($name, '_text') ? 'text' : 'jsonb');
                $kind = match (Types::kind($element)) {
                    'json' => 'json', 'int' => 'bigint', 'num' => 'decimal(54,18)', 'uuid' => 'char(36)', default => 'longtext'
                };
                $as = $this->c->claim($scope, $alias, [$column => $element] + (isset($item['ordinality']) ? [$item['columns'][1] ?? 'ordinality' => 'bigint'] : []));
                $order = isset($item['ordinality']) ? ', '.Db::quote($item['columns'][1] ?? 'ordinality').' for ordinality' : '';

                return "json_table({$list->sql}, '\$[*]' columns (".Db::quote($column)." {$kind} path '\$'{$order})) as ".$as;
        }
        throw SqlError::unsupported("Rows from {$name}()");
    }

    /** JSON as the rows of a table, or as rows with the columns that stand behind AS */
    private function fromJson(string $name, array $call, array $item, string $alias, Scope $scope): string
    {
        $types = [];
        if (str_contains($name, '_populate_')) {
            $like = $call['args'][0] ?? null;
            $table = ($like['k'] ?? '') === 'cast' ? $this->c->catalog->tables[str_contains($like['type'], '.') ? str_replace('"', '', $like['type']) : "public.{$like['type']}"] ?? null : null;
            if ($table === null) {
                throw SqlError::unsupported("{$name}() without the type of a table");
            }
            $types = array_map(fn ($column) => $column['type'], $table['columns']);
        } else {
            if (! isset($item['types']) || count($item['types']) !== count($item['columns'])) {
                throw new SqlError('a column definition list is required for functions returning "record"', '42601');
            }
            $types = array_combine($item['columns'], $item['types']);
        }
        $x = $this->c->as($this->c->expr($call['args'][str_contains($name, '_populate_') ? 1 : 0], $scope), 'jsonb');
        if (! $x->constant || substr_count($x->sql, "\x01") !== 1) {
            throw SqlError::unsupported("{$name}() of a column");
        }
        $value = $this->c->binds->valueOf($x->sql);
        $data = $value === null ? null : json_decode((string) $value, true, 512, JSON_BIGINT_AS_STRING);
        $list = str_ends_with($name, 'set') ? ($data ?? []) : [$data];
        $rows = [];
        foreach ($list as $one) {
            $row = [];
            foreach ($types as $column => $type) {
                $row[$column] = isset($one[$column]) ? Values::fromJson($one[$column], $type, $this->c->catalog->enumOf($type)) : null;
            }
            $rows[] = $row;
        }
        $as = $this->c->claim($scope, $alias, $types);

        return '('.$this->c->rowsSql($rows, $types).') as '.$as;
    }

    /** generate_series() of dates and times */
    private function series(array $args, X $from, string $alias, string $column, Scope $scope): string
    {
        $type = $from->kind() === 'date' ? 'timestamp with time zone' : $from->type;
        $to = $this->c->as($this->c->expr($args[1], $scope), $type);
        $step = $this->c->expr($args[2] ?? throw new SqlError('function generate_series does not exist with these arguments', '42883'), $scope);
        $step = $step->interval === null ? $this->c->cast($step, 'interval') : $step;
        if ($step->interval === null || isset($step->interval[3])) {
            throw SqlError::unsupported('generate_series() with a step of changing length');
        }
        $next = $this->c->add('+', new X('n', $type), $step)->sql;
        $compare = $step->interval[0] * 30 * 86_400_000_000 + $step->interval[1] * 86_400_000_000 + $step->interval[2] < 0 ? '>=' : '<=';
        $as = $this->c->claim($scope, $alias, [$column => $type]);
        $start = $this->c->as($from, $type)->sql;

        return "(with recursive \"~s\" (n) as (select cast({$start} as datetime(6)) union all select {$next} from \"~s\" where {$next} {$compare} {$to->sql}) select n as ".Db::quote($column)." from \"~s\" where n {$compare} {$to->sql}) as ".$as;
    }

    private function ownTable(array $overloads, array $call, array $item, string $alias, Scope $scope): string
    {
        $args = array_map(fn ($arg) => $this->c->expr($arg, $scope), $call['args']);
        $function = self::pick($overloads, count($args), array_keys($call['named'] ?? []), count($overloads) < 2 ? [] : [...$args, ...array_values(array_map(fn ($arg) => $this->c->expr($arg, $scope), $call['named'] ?? []))]) ?? throw new SqlError("function {$call['name']} does not exist with these arguments", '42883');
        $this->mayCall($function);
        if (($function['off'] ?? null) !== null) {
            throw new Unsupported("The function {$call['name']} is kept but does not run here: {$function['off']}");
        }
        $body = $function['language'] === 'sql' ? self::onlyReads($function['body']) : null;
        if ($body === null) {
            return $this->ownRows($function, $args, $call, $item, $alias, $scope);
        }
        $inside = new Scope;
        $inputs = array_values(array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out'));
        foreach ($inputs as $index => $input) {
            $x = $args[$index] ?? (isset($call['named'][$input['name']]) ? $this->c->expr($call['named'][$input['name']], $scope)
                : $this->c->expr(Parser::expression($input['default'] ?? 'null'), new Scope));
            $x = $this->c->as($x, $input['type']);
            $var = ['type' => $input['type'], 'sql' => $x->sql, 'constant' => $x->constant];
            if ($input['name'] !== null) {
                $inside->vars[$input['name']] = $var;
            }
            $inside->vars['$'.($index + 1)] = $var;
        }
        [$inside->function, $inside->own] = [$function['name'], $inside->vars];
        $before = $this->c->enforce;
        $this->c->enforce = $before && ! $function['definer'];
        try {
            $query = $this->c->apart(array_column($inside->vars, 'sql'), fn () => $this->c->select($body, $inside));
        } finally {
            $this->c->enforce = $before;
        }
        $columns = $query['cols'];
        $sql = $query['sql'];
        $row = $function['table'] === null ? $this->c->catalog->rowOf($function['returns']) : null;
        if ($function['table'] !== null || ($row !== null && count($row['columns']) === count($columns))) {
            $names = $row !== null ? array_keys($row['columns']) : array_column($function['table'], 'name');
            $sql = 'select '.implode(', ', array_map(fn ($old, $new) => 'r.'.Db::quote($old).' as '.Db::quote($new), array_keys($columns), $names))." from ({$sql}) as r";
            $columns = array_combine($names, array_values($columns));
        }
        if (isset($item['columns']) || ($function['table'] === null && $row === null && count($columns) === 1)) {
            $names = ($item['columns'] ?? [$alias]) + array_keys($columns);
            $sql = 'select '.implode(', ', array_map(fn ($old, $new) => 'r.'.Db::quote($old).' as '.Db::quote($new), array_keys($columns), $names))." from ({$sql}) as r";
            $columns = array_combine($names, array_values($columns));
        }
        $as = $this->c->claim($scope, $alias, $columns);

        return "({$sql}) as ".$as;
    }

    /** The query that a function in SQL is, or null when it is more than one or changes something */
    private static function onlyReads(string $body): ?array
    {
        if (count(Lexer::statements($body)) !== 1) {
            return null;
        }
        $query = Parser::statement(trim($body));
        foreach ([$query, ...array_column($query['with'] ?? [], 'q')] as $part) {
            if (! in_array($part['k'], ['select', 'set', 'values'], true) || isset($part['lock'])) {
                return null;
            }
        }

        return $query;
    }

    /** Rows of a function that runs step by step: it runs first, and its rows are put into the query */
    private function ownRows(array $function, array $args, array $call, array $item, string $alias, Scope $scope): string
    {
        $values = [];
        foreach (array_values(array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out')) as $index => $input) {
            $x = $args[$index] ?? (isset($call['named'][$input['name']]) ? $this->c->expr($call['named'][$input['name']], $scope)
                : $this->c->expr(Parser::expression($input['default'] ?? 'null'), new Scope));
            if (! $x->constant || $this->c->callRows === null) {
                throw SqlError::unsupported("Rows from {$call['name']}() for each row of another table");
            }
            $values[] = $this->c->as($x, $input['type']);
        }
        ['rows' => $rows, 'types' => $types] = ($this->c->callRows)($function, $values);
        if (count($types) === 1 && $function['table'] === null && $this->c->catalog->rowOf($function['returns']) === null) {
            // One plain value has the name of the function, or the name that the query gives it
            $rows = array_map(fn ($row) => [$alias => reset($row)], $rows);
            $types = [$alias => reset($types)];
        }
        if (isset($item['columns'])) {
            $names = $item['columns'] + array_keys($types);
            $rows = array_map(fn ($row) => array_combine($names, $row), $rows);
            $types = array_combine($names, $types);
        }
        [$sql] = [$this->c->rowsSql($rows, $types)];
        $as = $this->c->claim($scope, $alias, $types);

        return "({$sql}) as ".$as;
    }
}
