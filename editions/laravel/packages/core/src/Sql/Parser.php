<?php

namespace Socket\Core\Sql;

/**
 * Reads Postgres SQL into arrays. A node is an array whose 'k' says what it is.
 *
 * It reads what apps on Supabase write: queries, changes to rows, tables, policies, grants,
 * functions, triggers and views. Anything it does not know is an SqlError, so nothing is ever
 * run that was only half understood.
 */
class Parser
{
    /** @var list<array{0:string,1:string,2:int,3:int}> */
    protected array $tokens;

    protected int $at = 0;

    /** Words that end an expression or cannot name a column or an alias without quotes */
    private const RESERVED = [
        'all', 'and', 'any', 'array', 'as', 'asc', 'both', 'case', 'cast', 'check', 'collate', 'column', 'constraint',
        'create', 'cross', 'current_date', 'current_time', 'current_timestamp', 'current_user', 'default', 'desc', 'distinct', 'do', 'else',
        'end', 'except', 'false', 'fetch', 'for', 'foreign', 'from', 'full', 'grant', 'group', 'having', 'in', 'inner',
        'intersect', 'into', 'is', 'join', 'lateral', 'leading', 'left', 'like', 'ilike', 'limit', 'natural', 'not', 'null', 'offset', 'on',
        'only', 'or', 'order', 'primary', 'references', 'returning', 'right', 'select', 'session_user', 'some', 'table', 'then',
        'to', 'trailing', 'true', 'union', 'unique', 'user', 'using', 'variadic', 'when', 'where', 'window', 'with',
    ];

    public function __construct(protected string $sql)
    {
        $this->tokens = Lexer::tokens($sql);
    }

    // ------------------------------------------------------------------ entry points

    public static function expression(string $sql): array
    {
        $parser = new self($sql);
        $node = $parser->parseExpr();
        $parser->expectEnd();

        return $node;
    }

    public static function statement(string $sql): array
    {
        $parser = new self($sql);
        $node = $parser->parseStatement();
        $parser->takeOp(';');
        $parser->expectEnd();

        return $node;
    }

    public static function type(string $sql): string
    {
        $parser = new self($sql);
        $type = $parser->parseType();
        $parser->expectEnd();

        return $type;
    }

    // ------------------------------------------------------------------ tokens

    protected function peek(int $ahead = 0): array
    {
        return $this->tokens[min($this->at + $ahead, count($this->tokens) - 1)];
    }

    protected function next(): array
    {
        $token = $this->peek();
        if ($token[0] !== 'end') {
            $this->at++;
        }

        return $token;
    }

    protected function isWord(string $word, int $ahead = 0): bool
    {
        $token = $this->peek($ahead);

        return $token[0] === 'id' && $token[1] === $word;
    }

    protected function isWords(string ...$words): bool
    {
        foreach ($words as $index => $word) {
            if (! $this->isWord($word, $index)) {
                return false;
            }
        }

        return true;
    }

    protected function isOp(string $op, int $ahead = 0): bool
    {
        $token = $this->peek($ahead);

        return $token[0] === 'op' && $token[1] === $op;
    }

    protected function takeWord(string ...$words): bool
    {
        if (! $this->isWords(...$words)) {
            return false;
        }
        $this->at += count($words);

        return true;
    }

    protected function takeOp(string $op): bool
    {
        if (! $this->isOp($op)) {
            return false;
        }
        $this->at++;

        return true;
    }

    protected function expectWord(string ...$words): void
    {
        if (! $this->takeWord(...$words)) {
            $this->unexpected(strtoupper(implode(' ', $words)));
        }
    }

    protected function expectOp(string $op): void
    {
        if (! $this->takeOp($op)) {
            $this->unexpected("\"{$op}\"");
        }
    }

    protected function expectEnd(): void
    {
        if ($this->peek()[0] !== 'end') {
            $this->unexpected('the end of the statement');
        }
    }

    protected function unexpected(string $wanted = ''): never
    {
        $token = $this->peek();
        $near = $token[0] === 'end' ? 'at the end' : 'at or near "'.substr($this->sql, $token[2], min(40, $token[3] - $token[2])).'"';
        throw new SqlError("syntax error {$near}".($wanted === '' ? '' : ", expected {$wanted}"), '42601');
    }

    /** The text between a token and the one just read */
    protected function textFrom(int $tokenIndex): string
    {
        $from = $this->tokens[$tokenIndex][2];
        $to = $this->tokens[max($tokenIndex, $this->at - 1)][3];

        return substr($this->sql, $from, $to - $from);
    }

    protected function parseName(): string
    {
        $token = $this->peek();
        if ($token[0] !== 'id' && $token[0] !== 'qid') {
            $this->unexpected('a name');
        }
        $this->at++;

        return $token[1];
    }

    /** `name` or `schema.name` @return array{0:?string,1:string} */
    protected function parseQualified(): array
    {
        $first = $this->parseName();
        if ($this->takeOp('.')) {
            return [$first, $this->parseName()];
        }

        return [null, $first];
    }

    /** @return list<string> */
    protected function parseNames(): array
    {
        $this->expectOp('(');
        $names = [];
        do {
            $names[] = $this->parseName();
        } while ($this->takeOp(','));
        $this->expectOp(')');

        return $names;
    }

    protected function isReserved(array $token): bool
    {
        return $token[0] === 'id' && in_array($token[1], self::RESERVED, true);
    }

    // ------------------------------------------------------------------ types

    public function parseType(): string
    {
        $token = $this->peek();
        if ($token[0] !== 'id' && $token[0] !== 'qid') {
            $this->unexpected('a type');
        }
        $this->at++;
        $name = $token[1];
        if ($this->isOp('.') && in_array($this->peek(1)[0], ['id', 'qid'], true)) {
            $this->at++;
            $schema = $name;
            $name = $this->parseName();
            if (! in_array($schema, ['pg_catalog', 'extensions'], true)) {
                $name = $schema === 'public' ? $name : "{$schema}.{$name}";
            }
        }
        if ($name === 'double' && $this->takeWord('precision')) {
            $name = 'double precision';
        } elseif ($name === 'character' && $this->takeWord('varying')) {
            $name = 'character varying';
        } elseif ($name === 'bit' && $this->takeWord('varying')) {
            $name = 'bit varying';
        } elseif ($name === 'national' && $this->takeWord('character')) {
            $name = $this->takeWord('varying') ? 'character varying' : 'character';
        }
        $size = '';
        if ($this->isOp('(') && $this->peek(1)[0] === 'num') {
            $this->at++;
            $parts = [$this->next()[1]];
            while ($this->takeOp(',')) {
                $sign = $this->takeOp('-') ? '-' : '';
                $parts[] = $sign.$this->next()[1];
            }
            $this->expectOp(')');
            $size = '('.implode(',', $parts).')';
        }
        if ($name === 'time' || $name === 'timestamp') {
            if ($this->takeWord('with', 'time', 'zone')) {
                $size .= ' with time zone';
            } else {
                $this->takeWord('without', 'time', 'zone');
                $size .= ' without time zone';
            }
        }
        if ($name === 'interval') {
            foreach (['year', 'month', 'day', 'hour', 'minute', 'second'] as $unit) {
                if ($this->takeWord($unit)) {
                    $this->takeWord('to') && $this->next();
                }
            }
        }
        $type = Types::canonical($name.$size);
        while (true) {
            if ($this->isOp('[')) {
                $this->at++;
                if ($this->peek()[0] === 'num') {
                    $this->at++;
                }
                $this->expectOp(']');
                $type = str_ends_with($type, '[]') ? $type : $type.'[]';
            } elseif ($this->isWord('array') && ! $this->isOp('[', 1)) {
                $this->at++;
                $type .= '[]';
            } else {
                break;
            }
        }
        if ($this->isOp('%') && in_array($this->peek(1)[1], ['rowtype', 'type'], true)) {
            $type .= '%'.$this->peek(1)[1];
            $this->at += 2;
        }

        return $type;
    }

    // ------------------------------------------------------------------ expressions

    private const COMPARE = ['=', '<>', '<', '>', '<=', '>='];

    public function parseExpr(int $min = 0): array
    {
        $left = $this->parseUnary($min);
        while (true) {
            $token = $this->peek();
            if ($token[0] === 'end') {
                return $left;
            }
            if ($token[0] === 'op') {
                $op = $token[1];
                if ($op === '::' && $min <= 14) {
                    $this->at++;
                    $left = ['k' => 'cast', 'e' => $left, 'type' => $this->parseType()];
                    continue;
                }
                if ($op === '[' && $min <= 13) {
                    $this->at++;
                    $index = $this->isOp(':') ? null : $this->parseExpr();
                    if ($this->takeOp(':')) {
                        $left = ['k' => 'slice', 'e' => $left, 'from' => $index, 'to' => $this->isOp(']') ? null : $this->parseExpr()];
                        $this->expectOp(']');

                        continue;
                    }
                    if ($index === null) {
                        $this->unexpected('a value');
                    }
                    $this->expectOp(']');
                    $left = ['k' => 'index', 'e' => $left, 'i' => $index];
                    continue;
                }
                if ($op === '.' && $min <= 15 && $this->peek(1)[0] !== 'num') {
                    $this->at++;
                    $left = $this->takeOp('*')
                        ? ['k' => 'expand', 'e' => $left]
                        : ['k' => 'field', 'e' => $left, 'name' => $this->parseName()];
                    continue;
                }
                $level = match (true) {
                    in_array($op, self::COMPARE, true) => 4,
                    $op === '+' || $op === '-' => 8,
                    $op === '*' || $op === '/' || $op === '%' => 9,
                    $op === '^' => 10,
                    in_array($op, [')', ',', ';', ']', ':', '.', '(', ':=', '..', '::', '['], true) => -1,
                    default => 7,
                };
                if ($level < 0 || $level < $min) {
                    return $left;
                }
                $this->at++;
                $quantifier = null;
                foreach (['any', 'some', 'all'] as $word) {
                    if ($this->isWord($word) && $this->isOp('(', 1)) {
                        $quantifier = $word === 'all' ? 'all' : 'any';
                    }
                }
                if ($quantifier !== null) {
                    $this->at += 2;
                    $right = $this->startsQuery() ? ['k' => 'subq', 'q' => $this->parseQuery()] : $this->parseExpr();
                    $this->expectOp(')');
                    $left = ['k' => 'quant', 'op' => $op, 'l' => $left, 'r' => $right, 'q' => $quantifier];
                    continue;
                }
                $left = ['k' => 'bin', 'op' => $op, 'l' => $left, 'r' => $this->parseExpr($level + 1)];
                continue;
            }
            if ($token[0] !== 'id') {
                return $left;
            }
            $word = $token[1];
            if ($word === 'or' && $min <= 1) {
                $this->at++;
                $left = ['k' => 'bin', 'op' => 'or', 'l' => $left, 'r' => $this->parseExpr(2)];
                continue;
            }
            if ($word === 'and' && $min <= 2) {
                $this->at++;
                $left = ['k' => 'bin', 'op' => 'and', 'l' => $left, 'r' => $this->parseExpr(3)];
                continue;
            }
            if (($word === 'is' || $word === 'isnull' || $word === 'notnull') && $min <= 4) {
                $this->at++;
                $left = $this->parseIs($left, $word);
                continue;
            }
            if ($min <= 5) {
                $not = $word === 'not' && in_array($this->peek(1)[1], ['in', 'like', 'ilike', 'between', 'similar'], true) && $this->peek(1)[0] === 'id';
                $what = $not ? $this->peek(1)[1] : $word;
                if (in_array($what, ['in', 'like', 'ilike', 'between', 'similar'], true)) {
                    $this->at += $not ? 2 : 1;
                    $left = $this->parseMatch($left, $what, $not);
                    continue;
                }
            }
            if ($word === 'at' && $min <= 12 && $this->isWords('at', 'time', 'zone')) {
                $this->at += 3;
                $left = ['k' => 'func', 'schema' => null, 'name' => 'timezone', 'args' => [$this->parseExpr(13), $left]];
                continue;
            }
            if ($word === 'collate' && $min <= 13) {
                $this->at++;
                $name = strtolower($this->parseQualified()[1]);
                // By the letters alone. Every other order is the one that the project has anyway.
                in_array($name, ['c', 'posix', 'c.utf-8', 'c.utf8', 'ucs_basic', 'pg_c_utf8'], true) && $left = ['k' => 'collate', 'e' => $left];
                continue;
            }

            return $left;
        }
    }

    private function parseIs(array $left, string $word): array
    {
        if ($word !== 'is') {
            return ['k' => 'is', 'e' => $left, 'what' => 'null', 'not' => $word === 'notnull'];
        }
        $not = $this->takeWord('not');
        foreach (['null', 'true', 'false', 'unknown'] as $what) {
            if ($this->takeWord($what)) {
                return ['k' => 'is', 'e' => $left, 'what' => $what === 'unknown' ? 'null' : $what, 'not' => $not];
            }
        }
        if ($this->takeWord('distinct', 'from')) {
            return ['k' => 'distinct', 'l' => $left, 'r' => $this->parseExpr(5), 'not' => $not];
        }
        $this->unexpected('NULL, TRUE, FALSE or DISTINCT FROM');
    }

    private function parseMatch(array $left, string $what, bool $not): array
    {
        if ($what === 'in') {
            $this->expectOp('(');
            if ($this->startsQuery()) {
                $query = $this->parseQuery();
                $this->expectOp(')');

                return ['k' => 'in', 'e' => $left, 'q' => $query, 'not' => $not];
            }
            $list = [];
            do {
                $list[] = $this->parseExpr();
            } while ($this->takeOp(','));
            $this->expectOp(')');

            return ['k' => 'in', 'e' => $left, 'list' => $list, 'not' => $not];
        }
        if ($what === 'between') {
            $symmetric = $this->takeWord('symmetric');
            $low = $this->parseExpr(6);
            $this->expectWord('and');
            $high = $this->parseExpr(6);
            if ($symmetric) {
                throw SqlError::unsupported('BETWEEN SYMMETRIC');
            }

            return ['k' => 'between', 'e' => $left, 'a' => $low, 'b' => $high, 'not' => $not];
        }
        if ($what === 'similar') {
            throw SqlError::unsupported('SIMILAR TO');
        }
        foreach (['any', 'all'] as $quantifier) {
            if ($this->isWord($quantifier) && $this->isOp('(', 1)) {
                $this->at += 2;
                $right = $this->parseExpr();
                $this->expectOp(')');
                $node = ['k' => 'quant', 'op' => $what, 'l' => $left, 'r' => $right, 'q' => $quantifier];

                return $not ? ['k' => 'un', 'op' => 'not', 'e' => $node] : $node;
            }
        }
        $right = $this->parseExpr(6);
        $escape = $this->takeWord('escape') ? $this->parseExpr(6) : null;
        $node = ['k' => 'bin', 'op' => $what, 'l' => $left, 'r' => $right];
        if ($escape !== null) {
            $node['escape'] = $escape;
        }

        return $not ? ['k' => 'un', 'op' => 'not', 'e' => $node] : $node;
    }

    private function parseUnary(int $min): array
    {
        if ($this->isWord('not')) {
            $this->at++;

            return ['k' => 'un', 'op' => 'not', 'e' => $this->parseExpr(3)];
        }
        if ($this->isOp('-') || $this->isOp('+')) {
            $op = $this->next()[1];
            $e = $this->parseExpr(11);
            if ($e['k'] === 'lit' && in_array($e['type'], ['int', 'num'], true) && $op === '-') {
                return ['k' => 'lit', 'type' => $e['type'], 'v' => '-'.$e['v']];
            }

            return $op === '+' ? $e : ['k' => 'un', 'op' => '-', 'e' => $e];
        }

        return $this->parsePrimary();
    }

    /** @param int $ahead how many brackets belong to the place itself, as in ( select ... ) */
    protected function startsQuery(int $ahead = 0): bool
    {
        // ((select 1) union select 2) is a query, and ((select 1) + 1) is a value
        while ($this->isOp('(', $ahead)) {
            $after = $this->tokens[($this->closing()[$this->at + $ahead] ?? count($this->tokens) - 2) + 1] ?? ['end', ''];
            if ($after[1] !== ')' && ! ($after[0] === 'id' && in_array($after[1], ['union', 'intersect', 'except', 'order', 'limit', 'offset', 'fetch', 'for'], true)) && $after[0] !== 'end') {
                return false;
            }
            $ahead++;
        }

        return $this->isWord('select', $ahead) || $this->isWord('with', $ahead) || $this->isWord('values', $ahead);
    }

    /** @var ?array<int,int> */
    private ?array $closing = null;

    /** @return array<int,int> where each bracket that opens is closed */
    private function closing(): array
    {
        if ($this->closing === null) {
            $this->closing = $open = [];
            foreach ($this->tokens as $index => [$kind, $text]) {
                if ($kind === 'op' && $text === '(') {
                    $open[] = $index;
                } elseif ($kind === 'op' && $text === ')' && $open !== []) {
                    $this->closing[array_pop($open)] = $index;
                }
            }
        }

        return $this->closing;
    }

    private function parsePrimary(): array
    {
        $token = $this->peek();
        switch ($token[0]) {
            case 'num':
                $this->at++;

                return ['k' => 'lit', 'type' => ctype_digit($token[1]) ? 'int' : 'num', 'v' => $token[1]];
            case 'str':
                $this->at++;

                return ['k' => 'lit', 'type' => 'unknown', 'v' => $token[1]];
            case 'param':
                $this->at++;

                return ['k' => 'param', 'n' => (int) $token[1]];
            case 'op':
                if ($token[1] === '(') {
                    if ($this->startsQuery(1)) {
                        $this->at++;
                        $query = $this->parseQuery();
                        $this->expectOp(')');

                        return ['k' => 'subq', 'q' => $query];
                    }
                    $this->at++;
                    $first = $this->parseExpr();
                    if ($this->takeOp(',')) {
                        $items = [$first];
                        do {
                            $items[] = $this->parseExpr();
                        } while ($this->takeOp(','));
                        $this->expectOp(')');

                        return ['k' => 'row', 'items' => $items];
                    }
                    $this->expectOp(')');

                    return $first;
                }
                if ($token[1] === '*') {
                    $this->at++;

                    return ['k' => 'star'];
                }
                $this->unexpected('a value');
                // no break
            case 'end':
                $this->unexpected('a value');
        }
        if ($token[0] === 'id') {
            $special = $this->parseSpecial($token[1]);
            if ($special !== null) {
                return $special;
            }
            if ($this->isReserved($token)) {
                $this->unexpected('a value');
            }
        }

        return $this->parseNameOrCall();
    }

    private function parseSpecial(string $word): ?array
    {
        switch ($word) {
            case 'null':
                $this->at++;

                return ['k' => 'lit', 'type' => 'null', 'v' => null];
            case 'true':
            case 'false':
                $this->at++;

                return ['k' => 'lit', 'type' => 'bool', 'v' => $word === 'true'];
            case 'current_timestamp':
            case 'localtimestamp':
            case 'current_date':
            case 'current_time':
            case 'current_user':
            case 'session_user':
            case 'current_role':
            case 'user':
                $this->at++;

                return ['k' => 'func', 'schema' => null, 'name' => match ($word) {
                    'current_timestamp' => 'now', 'user', 'current_role' => 'current_user', default => $word
                }, 'args' => []];
            case 'case':
                return $this->parseCase();
            case 'exists':
                if (! $this->isOp('(', 1)) {
                    return null;
                }
                $this->at += 2;
                $query = $this->parseQuery();
                $this->expectOp(')');

                return ['k' => 'exists', 'q' => $query];
            case 'array':
                $this->at++;
                if ($this->takeOp('(')) {
                    $query = $this->parseQuery();
                    $this->expectOp(')');

                    return ['k' => 'arrayq', 'q' => $query];
                }

                return $this->parseArray();
            case 'row':
                if (! $this->isOp('(', 1)) {
                    return null;
                }
                $this->at += 2;
                $items = [];
                if (! $this->isOp(')')) {
                    do {
                        $items[] = $this->parseExpr();
                    } while ($this->takeOp(','));
                }
                $this->expectOp(')');

                return ['k' => 'row', 'items' => $items];
            case 'left':
            case 'right':
                if (! $this->isOp('(', 1)) {
                    return null;
                }
                $name = $this->next()[1];

                return $this->parseCall(null, $name);
            case 'cast':
                $this->at++;
                $this->expectOp('(');
                $e = $this->parseExpr();
                $this->expectWord('as');
                $type = $this->parseType();
                $this->expectOp(')');

                return ['k' => 'cast', 'e' => $e, 'type' => $type];
            case 'extract':
                if (! $this->isOp('(', 1)) {
                    return null;
                }
                $this->at += 2;
                $field = $this->next()[1];
                $this->expectWord('from');
                $e = $this->parseExpr();
                $this->expectOp(')');

                return ['k' => 'func', 'schema' => null, 'name' => 'date_part', 'args' => [['k' => 'lit', 'type' => 'unknown', 'v' => $field], $e]];
            case 'position':
                if (! $this->isOp('(', 1)) {
                    return null;
                }
                $this->at += 2;
                $needle = $this->parseExpr(6);
                $this->expectWord('in');
                $hay = $this->parseExpr();
                $this->expectOp(')');

                return ['k' => 'func', 'schema' => null, 'name' => 'strpos', 'args' => [$hay, $needle]];
            case 'substring':
                if (! $this->isOp('(', 1)) {
                    return null;
                }
                $this->at += 2;
                $args = [$this->parseExpr()];
                if ($this->takeWord('from')) {
                    $args[] = $this->parseExpr();
                    if ($this->takeWord('for')) {
                        $args[] = $this->parseExpr();
                    }
                } elseif ($this->takeWord('for')) {
                    $args[] = ['k' => 'lit', 'type' => 'int', 'v' => '1'];
                    $args[] = $this->parseExpr();
                } else {
                    while ($this->takeOp(',')) {
                        $args[] = $this->parseExpr();
                    }
                }
                $this->expectOp(')');

                return ['k' => 'func', 'schema' => null, 'name' => 'substring', 'args' => $args];
            case 'trim':
                if (! $this->isOp('(', 1)) {
                    return null;
                }
                $this->at += 2;
                $name = 'btrim';
                foreach (['leading' => 'ltrim', 'trailing' => 'rtrim', 'both' => 'btrim'] as $side => $function) {
                    if ($this->takeWord($side)) {
                        $name = $function;
                    }
                }
                if ($this->takeWord('from')) {
                    $args = [$this->parseExpr()];
                } else {
                    $args = [$this->parseExpr()];
                    if ($this->takeWord('from')) {
                        $args = [$this->parseExpr(), $args[0]];
                    } elseif ($this->takeOp(',')) {
                        $args[] = $this->parseExpr();
                    }
                }
                $this->expectOp(')');

                return ['k' => 'func', 'schema' => null, 'name' => $name, 'args' => $args];
        }

        return null;
    }

    private function parseArray(): array
    {
        $this->expectOp('[');
        $items = [];
        if (! $this->isOp(']')) {
            do {
                $items[] = $this->isOp('[') ? $this->parseArray() : $this->parseExpr();
            } while ($this->takeOp(','));
        }
        $this->expectOp(']');

        return ['k' => 'array', 'items' => $items];
    }

    private function parseCase(): array
    {
        $this->expectWord('case');
        $operand = $this->isWord('when') ? null : $this->parseExpr();
        $whens = [];
        while ($this->takeWord('when')) {
            $condition = $this->parseExpr();
            $this->expectWord('then');
            $whens[] = [$condition, $this->parseExpr()];
        }
        $else = $this->takeWord('else') ? $this->parseExpr() : null;
        $this->expectWord('end');

        return ['k' => 'case', 'e' => $operand, 'whens' => $whens, 'else' => $else];
    }

    private const TYPE_WORDS = [
        'date', 'timestamp', 'timestamptz', 'time', 'timetz', 'interval', 'json', 'jsonb', 'uuid', 'text', 'numeric', 'integer', 'bigint',
        'boolean', 'bytea', 'inet', 'double', 'float8', 'int', 'varchar',
    ];

    private function parseNameOrCall(): array
    {
        // interval '1 day', date '2026-01-01', timestamp with time zone '...'
        $token = $this->peek();
        if ($token[0] === 'id' && in_array($token[1], self::TYPE_WORDS, true)) {
            $mark = $this->at;
            try {
                $type = $this->parseType();
                if ($this->peek()[0] === 'str') {
                    return ['k' => 'cast', 'e' => ['k' => 'lit', 'type' => 'unknown', 'v' => $this->next()[1]], 'type' => $type];
                }
            } catch (SqlError) {
            }
            $this->at = $mark;
        }

        $parts = [$this->parseName()];
        while ($this->isOp('.') && ! $this->isOp('(', 1)) {
            if ($this->isOp('*', 1)) {
                $this->at += 2;

                return ['k' => 'star', 'table' => end($parts)];
            }
            if (! in_array($this->peek(1)[0], ['id', 'qid'], true)) {
                break;
            }
            $this->at++;
            $parts[] = $this->parseName();
        }
        if ($this->isOp('(')) {
            if (count($parts) > 2) {
                $this->unexpected();
            }

            return $this->parseCall(count($parts) === 2 ? $parts[0] : null, end($parts));
        }

        return ['k' => 'col', 'p' => $parts];
    }

    private function parseCall(?string $schema, string $name): array
    {
        $this->expectOp('(');
        $node = ['k' => 'func', 'schema' => $schema, 'name' => $name, 'args' => []];
        if ($this->takeOp('*')) {
            $node['star'] = true;
        } elseif (! $this->isOp(')')) {
            if ($this->takeWord('distinct')) {
                $node['distinct'] = true;
            } else {
                $this->takeWord('all');
            }
            do {
                if ($this->takeWord('variadic')) {
                    throw SqlError::unsupported('VARIADIC');
                }
                if (in_array($this->peek()[0], ['id', 'qid'], true) && ($this->isOp('=>', 1) || $this->isOp(':=', 1))) {
                    $argument = $this->parseName();
                    $this->at++;
                    $node['named'][$argument] = $this->parseExpr();
                } else {
                    $node['args'][] = $this->parseExpr();
                }
            } while ($this->takeOp(','));
            if ($this->takeWord('order', 'by')) {
                $node['order'] = $this->parseOrder();
            }
        }
        $this->expectOp(')');
        if ($this->isWord('filter') && $this->isOp('(', 1)) {
            $this->at += 2;
            $this->expectWord('where');
            $node['filter'] = $this->parseExpr();
            $this->expectOp(')');
        }
        if ($this->takeWord('within', 'group')) {
            throw SqlError::unsupported('WITHIN GROUP');
        }
        if ($this->takeWord('over')) {
            $this->expectOp('(');
            $over = ['partition' => [], 'order' => []];
            if ($this->takeWord('partition', 'by')) {
                do {
                    $over['partition'][] = $this->parseExpr();
                } while ($this->takeOp(','));
            }
            if ($this->takeWord('order', 'by')) {
                $over['order'] = $this->parseOrder();
            }
            if (! $this->isOp(')')) {
                throw SqlError::unsupported('A window frame');
            }
            $this->expectOp(')');
            $node['over'] = $over;
        }

        return $node;
    }

    /** @return list<array{e:array,desc:bool,nulls:?string}> */
    protected function parseOrder(): array
    {
        $order = [];
        do {
            $item = ['e' => $this->parseExpr(), 'desc' => false, 'nulls' => null];
            if ($this->takeWord('desc')) {
                $item['desc'] = true;
            } else {
                $this->takeWord('asc');
            }
            if ($this->takeWord('nulls')) {
                $item['nulls'] = $this->next()[1] === 'first' ? 'first' : 'last';
            }
            $order[] = $item;
        } while ($this->takeOp(','));

        return $order;
    }

    // ------------------------------------------------------------------ queries

    /** @return array{0:list<array>,1:bool} */
    private function parseWithList(): array
    {
        $this->expectWord('with');
        $recursive = $this->takeWord('recursive');
        $with = [];
        do {
            $name = $this->parseName();
            $columns = $this->isOp('(') ? $this->parseNames() : null;
            $this->expectWord('as');
            $this->takeWord('not');
            $this->takeWord('materialized');
            $this->expectOp('(');
            $with[] = ['name' => $name, 'columns' => $columns, 'q' => $this->parseStatement()];
            $this->expectOp(')');
        } while ($this->takeOp(','));

        return [$with, $recursive];
    }

    public function parseQuery(): array
    {
        [$with, $recursive] = $this->isWord('with') ? $this->parseWithList() : [[], false];
        $query = $this->parseSelectCore();
        while (true) {
            $set = null;
            foreach (['union', 'intersect', 'except'] as $word) {
                if ($this->takeWord($word)) {
                    $set = $word;
                }
            }
            if ($set === null) {
                break;
            }
            $all = $this->takeWord('all');
            $this->takeWord('distinct');
            $query = ['k' => 'set', 'op' => $set, 'all' => $all, 'l' => $query, 'r' => $this->parseSelectCore(), 'order' => [], 'limit' => null, 'offset' => null];
        }
        if ($this->takeWord('order', 'by')) {
            $query['order'] = $this->parseOrder();
        }
        while (true) {
            if ($this->takeWord('limit')) {
                $query['limit'] = $this->takeWord('all') ? null : $this->parseExpr();
            } elseif ($this->takeWord('offset')) {
                $query['offset'] = $this->parseExpr();
                $this->takeWord('rows') || $this->takeWord('row');
            } elseif ($this->takeWord('fetch')) {
                $this->next();
                $query['limit'] = $this->peek()[0] === 'num' ? $this->parseExpr() : ['k' => 'lit', 'type' => 'int', 'v' => '1'];
                $this->next();
                $this->expectWord('only');
            } elseif ($this->takeWord('for')) {
                $mode = $this->next()[1];
                if (! in_array($mode, ['update', 'share', 'no', 'key'], true)) {
                    $this->unexpected();
                }
                if ($mode === 'no') {
                    $this->expectWord('key', 'update');
                } elseif ($mode === 'key') {
                    $this->expectWord('share');
                }
                $query['lock'] = in_array($mode, ['update', 'no'], true) ? 'update' : 'share';
                if ($this->takeWord('skip', 'locked')) {
                    $query['skip'] = true;
                } else {
                    $this->takeWord('nowait');
                }
            } else {
                break;
            }
        }
        if ($with !== []) {
            $query['with'] = $with;
            $query['recursive'] = $recursive;
        }

        return $query;
    }

    private function parseSelectCore(): array
    {
        if ($this->takeOp('(')) {
            $query = $this->parseQuery();
            $this->expectOp(')');

            return $query;
        }
        if ($this->takeWord('values')) {
            $rows = [];
            do {
                $this->expectOp('(');
                $row = [];
                do {
                    $row[] = $this->takeWord('default') ? ['k' => 'default'] : $this->parseExpr();
                } while ($this->takeOp(','));
                $this->expectOp(')');
                $rows[] = $row;
            } while ($this->takeOp(','));

            return ['k' => 'values', 'rows' => $rows, 'order' => [], 'limit' => null, 'offset' => null];
        }
        $this->expectWord('select');
        $query = [
            'k' => 'select', 'distinct' => false, 'items' => [], 'from' => [], 'where' => null,
            'group' => [], 'having' => null, 'order' => [], 'limit' => null, 'offset' => null,
        ];
        if ($this->takeWord('distinct')) {
            $query['distinct'] = true;
            if ($this->takeWord('on')) {
                $this->expectOp('(');
                $query['distinct_on'] = [];
                do {
                    $query['distinct_on'][] = $this->parseExpr();
                } while ($this->takeOp(','));
                $this->expectOp(')');
            }
        } else {
            $this->takeWord('all');
        }
        $stops = ['from', 'where', 'into', 'group', 'having', 'order', 'limit', 'offset', 'union', 'intersect', 'except', 'for', 'fetch'];
        $bare = $this->peek();
        if ($bare[0] !== 'end' && ! ($bare[0] === 'op' && in_array($bare[1], [')', ';'], true)) && ! ($bare[0] === 'id' && in_array($bare[1], $stops, true) && ! $this->isOp('.', 1) && ! $this->isOp('(', 1))) {
            $query['items'] = $this->parseItems();
        }
        if ($this->takeWord('into')) {
            $strict = $this->takeWord('strict');
            $into = [];
            do {
                $into[] = $this->parseTarget();
            } while ($this->takeOp(','));
            $query['into'] = $into;
            $query['strict'] = $strict;
        }
        if ($this->takeWord('from')) {
            do {
                $query['from'][] = $this->parseFrom();
            } while ($this->takeOp(','));
        }
        if ($this->takeWord('where')) {
            $query['where'] = $this->parseExpr();
        }
        if ($this->takeWord('group', 'by')) {
            do {
                $query['group'][] = $this->parseExpr();
            } while ($this->takeOp(','));
        }
        if ($this->takeWord('having')) {
            $query['having'] = $this->parseExpr();
        }

        return $query;
    }

    /** A variable that a value goes into: `name` or `record.field` */
    protected function parseTarget(): string
    {
        $name = $this->parseName();
        while ($this->takeOp('.')) {
            $name .= '.'.$this->parseName();
        }

        return $name;
    }

    /** @return list<array{e:array,as:?string}> */
    protected function parseItems(): array
    {
        $items = [];
        do {
            $e = $this->parseExpr();
            $as = null;
            if ($this->takeWord('as')) {
                $as = $this->parseName();
            } elseif ($this->peek()[0] === 'qid' || ($this->peek()[0] === 'id' && ! $this->isReserved($this->peek()))) {
                $as = $this->parseName();
            }
            $items[] = ['e' => $e, 'as' => $as];
        } while ($this->takeOp(','));

        return $items;
    }

    private function parseFrom(): array
    {
        $left = $this->parseFromItem();
        while (true) {
            $type = null;
            if ($this->takeWord('cross', 'join')) {
                $left = ['k' => 'join', 'type' => 'cross', 'l' => $left, 'r' => $this->parseFromItem(), 'on' => null];
                continue;
            }
            if ($this->isWord('natural')) {
                throw SqlError::unsupported('NATURAL JOIN');
            }
            if ($this->takeWord('join') || $this->takeWord('inner', 'join')) {
                $type = 'inner';
            } elseif ($this->isWord('left') || $this->isWord('right') || $this->isWord('full')) {
                $type = $this->next()[1];
                $this->takeWord('outer');
                $this->expectWord('join');
            }
            if ($type === null) {
                return $left;
            }
            if ($type === 'full') {
                throw SqlError::unsupported('FULL JOIN');
            }
            $right = $this->parseFromItem();
            $node = ['k' => 'join', 'type' => $type, 'l' => $left, 'r' => $right, 'on' => null];
            if ($this->takeWord('on')) {
                $node['on'] = $this->parseExpr();
            } elseif ($this->takeWord('using')) {
                $node['using'] = $this->parseNames();
            } else {
                $this->unexpected('ON');
            }
            $left = $node;
        }
    }

    private function parseFromItem(): array
    {
        $lateral = $this->takeWord('lateral');
        if ($this->isOp('(')) {
            if ($this->startsQuery(1)) {
                $this->at++;
                $query = $this->parseQuery();
                $this->expectOp(')');
                $item = ['k' => 'sub', 'q' => $query, 'lateral' => $lateral];
            } else {
                $this->at++;
                $item = $this->parseFrom();
                $this->expectOp(')');

                return $item;
            }
        } else {
            $this->takeWord('only');
            [$schema, $name] = $this->parseQualified();
            if ($this->isOp('(')) {
                $item = ['k' => 'fromfunc', 'f' => $this->parseCall($schema, $name)];
                if ($this->takeWord('with', 'ordinality')) {
                    $item['ordinality'] = true;
                }
            } else {
                $this->takeOp('*');
                $item = ['k' => 'table', 'schema' => $schema, 'name' => $name];
            }
        }
        $item['as'] = null;
        if ($this->takeWord('as')) {
            // A function that gives records may have only its columns named
            $item['as'] = $this->isOp('(') && $item['k'] === 'fromfunc' ? $item['f']['name'] : $this->parseName();
        } elseif ($this->peek()[0] === 'qid' || ($this->peek()[0] === 'id' && ! $this->isReserved($this->peek())
            && ! in_array($this->peek()[1], ['set', 'loop'], true))) {
            $item['as'] = $this->parseName();
        }
        if ($item['as'] !== null && $this->isOp('(')) {
            $this->at++;
            $columns = [];
            do {
                $columns[] = $this->parseName();
                if (! $this->isOp(',') && ! $this->isOp(')')) {
                    $item['types'][] = $this->parseType();
                }
            } while ($this->takeOp(','));
            $this->expectOp(')');
            $item['columns'] = $columns;
        }

        return $item;
    }

    // ------------------------------------------------------------------ statements

    public function parseStatement(): array
    {
        $token = $this->peek();
        $word = $token[0] === 'id' ? $token[1] : ($token[1] === '(' ? 'select' : '');
        switch ($word) {
            case 'select':
            case 'values':
                return $this->parseQuery();
            case 'with':
                return $this->parseWith();
            case 'explain':
                return $this->parseExplain();
            case 'insert':
                return $this->parseInsert();
            case 'update':
                return $this->parseUpdate();
            case 'delete':
                return $this->parseDelete();
        }

        return (new DdlParser($this->sql, $this->tokens, $this->at))->run($this->at);
    }

    private function parseExplain(): array
    {
        $this->at++;
        $runs = false;
        if ($this->takeOp('(')) {
            do {
                $option = $this->next()[1];
                $value = $this->isOp(',') || $this->isOp(')') ? 'true' : strtolower((string) $this->next()[1]);
                $runs = $runs || ($option === 'analyze' && ! in_array($value, ['false', 'off', '0'], true));
                if ($option === 'format' && $value !== 'text') {
                    throw SqlError::unsupported('EXPLAIN in this format');
                }
            } while ($this->takeOp(','));
            $this->expectOp(')');
        } else {
            $runs = $this->takeWord('analyze');
            $this->takeWord('verbose');
        }

        return ['k' => 'explain', 'q' => $this->parseStatement(), 'analyze' => $runs];
    }

    /** `with ... insert/update/delete` keeps its with list on the statement it belongs to */
    private function parseWith(): array
    {
        $begin = $this->at;
        $depth = 0;
        for ($i = $this->at + 1; $this->tokens[$i][0] !== 'end'; $i++) {
            [$type, $value] = $this->tokens[$i];
            if ($type === 'op') {
                $depth += $value === '(' ? 1 : ($value === ')' ? -1 : 0);
                if ($depth < 0) {
                    break;
                }
            }
            if ($depth === 0 && $type === 'id' && in_array($value, ['insert', 'update', 'delete'], true)) {
                $this->at = $begin;
                [$with, $recursive] = $this->parseWithList();

                return ['with' => $with, 'recursive' => $recursive] + $this->parseStatement();
            }
        }

        return $this->parseQuery();
    }

    private function parseInsert(): array
    {
        $this->expectWord('insert', 'into');
        [$schema, $name] = $this->parseQualified();
        $as = $this->takeWord('as') ? $this->parseName() : null;
        $columns = null;
        if ($this->isOp('(') && ! $this->startsQuery(1)) {
            $columns = $this->parseNames();
        }
        if ($this->takeWord('overriding')) {
            $this->next();
            $this->expectWord('value');
        }
        $node = ['k' => 'insert', 'schema' => $schema, 'name' => $name, 'as' => $as, 'columns' => $columns, 'q' => null, 'conflict' => null, 'returning' => null];
        if (! $this->takeWord('default', 'values')) {
            $node['q'] = $this->parseQuery();
        }
        if ($this->takeWord('on', 'conflict')) {
            $conflict = ['columns' => null, 'constraint' => null, 'set' => null, 'where' => null];
            if ($this->isOp('(')) {
                $conflict['columns'] = $this->parseNames();
                if ($this->takeWord('where')) {
                    $this->parseExpr();
                    throw SqlError::unsupported('ON CONFLICT on a partial index');
                }
            } elseif ($this->takeWord('on', 'constraint')) {
                $conflict['constraint'] = $this->parseName();
            }
            $this->expectWord('do');
            if (! $this->takeWord('nothing')) {
                $this->expectWord('update', 'set');
                $conflict['set'] = $this->parseSet();
                if ($this->takeWord('where')) {
                    $conflict['where'] = $this->parseExpr();
                }
            }
            $node['conflict'] = $conflict;
        }
        $node['returning'] = $this->parseReturning($node);

        return $node;
    }

    /** @return list<array{0:string,1:array}> */
    private function parseSet(): array
    {
        $set = [];
        do {
            if ($this->isOp('(')) {
                $names = $this->parseNames();
                $this->expectOp('=');
                $row = $this->parseExpr();
                $values = $row['k'] === 'row' ? $row['items'] : [$row];
                if ($row['k'] === 'subq' && $row['q']['k'] === 'select' && count($row['q']['items']) === count($names) && count($names) > 1) {
                    // Each column gets the same query with only its own part of the answer
                    $values = array_map(fn ($item) => ['k' => 'subq', 'q' => ['items' => [$item]] + $row['q']], $row['q']['items']);
                }
                if (count($values) !== count($names)) {
                    throw SqlError::unsupported('SET of several columns from one query');
                }
                foreach ($names as $index => $name) {
                    $set[] = [$name, $values[$index]];
                }
            } else {
                $name = $this->parseName();
                $this->expectOp('=');
                $set[] = [$name, $this->takeWord('default') ? ['k' => 'default'] : $this->parseExpr()];
            }
        } while ($this->takeOp(','));

        return $set;
    }

    private function parseUpdate(): array
    {
        $this->expectWord('update');
        $this->takeWord('only');
        [$schema, $name] = $this->parseQualified();
        $as = null;
        if ($this->takeWord('as') || ! $this->isWord('set')) {
            $as = $this->parseName();
        }
        $this->expectWord('set');
        $node = ['k' => 'update', 'schema' => $schema, 'name' => $name, 'as' => $as, 'set' => $this->parseSet(), 'from' => [], 'where' => null, 'returning' => null];
        if ($this->takeWord('from')) {
            do {
                $node['from'][] = $this->parseFrom();
            } while ($this->takeOp(','));
        }
        if ($this->takeWord('where')) {
            $node['where'] = $this->parseExpr();
        }
        $node['returning'] = $this->parseReturning($node);

        return $node;
    }

    private function parseDelete(): array
    {
        $this->expectWord('delete', 'from');
        $this->takeWord('only');
        [$schema, $name] = $this->parseQualified();
        $as = null;
        if ($this->takeWord('as') || ($this->peek()[0] === 'id' && ! $this->isReserved($this->peek()))) {
            $as = $this->parseName();
        }
        $node = ['k' => 'delete', 'schema' => $schema, 'name' => $name, 'as' => $as, 'from' => [], 'where' => null, 'returning' => null];
        if ($this->takeWord('using')) {
            do {
                $node['from'][] = $this->parseFrom();
            } while ($this->takeOp(','));
        }
        if ($this->takeWord('where')) {
            $node['where'] = $this->parseExpr();
        }
        $node['returning'] = $this->parseReturning($node);

        return $node;
    }

    private function parseReturning(array &$node): ?array
    {
        if (! $this->takeWord('returning')) {
            return null;
        }
        $items = $this->parseItems();
        if ($this->takeWord('into')) {
            $node['strict'] = $this->takeWord('strict');
            do {
                $node['into'][] = $this->parseTarget();
            } while ($this->takeOp(','));
        }

        return $items;
    }
}
