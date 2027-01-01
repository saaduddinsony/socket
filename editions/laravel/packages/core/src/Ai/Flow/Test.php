<?php

namespace Socket\Core\Ai\Flow;

/**
 * Says whether an expression of a condition holds: <agent_1.output> == 'yes' and <starter_1.output.age> >= 18.
 * What the blocks said goes in as values, so nothing in it is ever read as a part of the expression.
 */
final class Test
{
    /** @var list<array{0:string,1:mixed}> kind and value */
    private array $tokens = [];

    private int $at = 0;

    private int $deep = 0;

    private function __construct(private string $text, private Outputs $outputs) {}

    public static function holds(string $text, Outputs $outputs): bool
    {
        if (trim($text) === '') {
            return false;
        }
        if (strlen($text) > 10_000) {
            throw new Failed('The expression is too long');
        }
        $test = new self($text, $outputs);
        $test->read();
        $value = $test->any();
        if (isset($test->tokens[$test->at])) {
            throw new Failed('The expression goes on where it should end, at '.$test->near());
        }

        return self::true($value);
    }

    private function near(): string
    {
        $token = $this->tokens[$this->at] ?? null;

        return $token === null ? 'its end' : '"'.mb_strcut(Outputs::text($token[1]), 0, 40).'"';
    }

    private function read(): void
    {
        $text = $this->text;
        for ($at = 0, $end = strlen($text); $at < $end;) {
            if (preg_match('/\G\s+/', $text, $m, 0, $at)) {
                $at += strlen($m[0]);
            } elseif (preg_match('/\G<([^<>\r\n]{1,400})>/', $text, $m, 0, $at) && $this->outputs->named($m[1]) !== null) {
                [$found, $value] = $this->outputs->find($m[1]);
                $this->tokens[] = ['value', $found ? $value : null];
                $at += strlen($m[0]);
            } elseif (preg_match('/\G\{\{\s*variables\.[^{}\r\n]{1,400}?\s*\}\}/', $text, $m, 0, $at)) {
                $value = $this->outputs->fill($m[0]);
                $this->tokens[] = ['value', $value === $m[0] ? null : $value];
                $at += strlen($m[0]);
            } elseif (preg_match('/\G(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/i', $text, $m, 0, $at)) {
                $this->tokens[] = ['value', $m[0] + 0];
                $at += strlen($m[0]);
            } elseif (preg_match('/\G(["\'])((?:\\\\.|(?!\1)[^\\\\])*)\1/s', $text, $m, 0, $at)) {
                $plain = preg_replace_callback('/\\\\(.)/s', fn ($one) => ['n' => "\n", 't' => "\t", 'r' => "\r"][$one[1]] ?? $one[1], $m[2]);
                $this->tokens[] = ['value', Outputs::text($this->outputs->fill($plain))];
                $at += strlen($m[0]);
            } elseif (preg_match('/\G(?:==|!=|<=|>=|&&|\|\||\/\/|[<>+\-*\/%()\[\].,!])/', $text, $m, 0, $at)) {
                $this->tokens[] = ['op', ['&&' => 'and', '||' => 'or', '!' => 'not'][$m[0]] ?? $m[0]];
                $at += strlen($m[0]);
            } elseif (preg_match('/\G[A-Za-z_]\w*/', $text, $m, 0, $at)) {
                $word = strtolower($m[0]);
                $this->tokens[] = match ($word) {
                    'and', 'or', 'not', 'in' => ['op', $word],
                    'true', 'false' => ['value', $word === 'true'],
                    'none', 'null' => ['value', null],
                    default => ['name', $m[0]],
                };
                $at += strlen($m[0]);
            } else {
                throw new Failed('The expression cannot be read at "'.mb_strcut(substr($text, $at), 0, 40).'"');
            }
        }
    }

    private function is(string ...$signs): ?string
    {
        $token = $this->tokens[$this->at] ?? null;
        if ($token !== null && $token[0] === 'op' && in_array($token[1], $signs, true)) {
            $this->at++;

            return $token[1];
        }

        return null;
    }

    private static function true(mixed $value): bool
    {
        // The words of a form are texts, and "false" is not meant as a yes
        return is_string($value) ? ! in_array(strtolower(trim($value)), ['', 'false', 'none', 'null'], true) : (bool) $value;
    }

    private function any(): mixed
    {
        if (++$this->deep > 100) {
            throw new Failed('The expression is nested too deeply');
        }
        $left = $this->each();
        while ($this->is('or') !== null) {
            $right = $this->each();
            $left = self::true($left) ? $left : $right;
        }
        $this->deep--;

        return $left;
    }

    private function each(): mixed
    {
        $left = $this->no();
        while ($this->is('and') !== null) {
            $right = $this->no();
            $left = self::true($left) ? $right : $left;
        }

        return $left;
    }

    private function no(): mixed
    {
        for ($times = 0; $this->is('not') !== null; $times++);
        $value = $this->compared();

        return $times === 0 ? $value : ($times % 2 === 1) !== self::true($value);
    }

    private function compared(): mixed
    {
        $left = $this->sum();
        $all = true;
        for ($first = true; ; $first = false) {
            $not = ($this->tokens[$this->at] ?? null) === ['op', 'not'] && ($this->tokens[$this->at + 1] ?? null) === ['op', 'in'];
            $not && $this->at++;
            $sign = $this->is('==', '!=', '<', '>', '<=', '>=', 'in');
            if ($sign === null) {
                return $first ? $left : $all;
            }
            $right = $this->sum();
            $holds = match ($sign) {
                '==' => self::same($left, $right),
                '!=' => ! self::same($left, $right),
                'in' => $not !== self::within($left, $right),
                default => self::order($left, $sign, $right),
            };
            $all = $all && $holds;
            $left = $right;
        }
    }

    private static function same(mixed $left, mixed $right): bool
    {
        if (is_bool($left) || is_bool($right)) {
            $yes = fn ($one) => is_string($one) ? ['true' => true, 'false' => false][strtolower(trim($one))] ?? $one : (is_int($one) || is_float($one) ? ($one == 1 ? true : ($one == 0 ? false : $one)) : $one);

            return $yes($left) === $yes($right);
        }
        if ($left === null || $right === null) {
            return $left === $right;
        }
        if (is_array($left) || is_array($right) || is_object($left) || is_object($right)) {
            return json_decode(json_encode($left), true) == json_decode(json_encode($right), true);
        }

        return is_numeric($left) && is_numeric($right) && ! (is_string($left) && is_string($right)) ? $left + 0 == $right + 0 : (string) $left === (string) $right;
    }

    private static function within(mixed $one, mixed $many): bool
    {
        if (is_string($many)) {
            $one = Outputs::text($one);

            return $one === '' || str_contains($many, $one);
        }
        if ($many instanceof \stdClass || (is_array($many) && ! array_is_list($many))) {
            return array_key_exists(Outputs::text($one), (array) $many);
        }
        foreach (is_array($many) ? $many : [] as $each) {
            if (self::same($one, $each)) {
                return true;
            }
        }

        return false;
    }

    private static function order(mixed $left, string $sign, mixed $right): bool
    {
        $plain = fn ($one) => is_int($one) || is_float($one) || is_string($one);
        if (! $plain($left) || ! $plain($right)) {
            // Nothing is neither more nor less than something
            return false;
        }
        $by = is_numeric($left) && is_numeric($right) ? $left + 0 <=> $right + 0 : strcmp((string) $left, (string) $right);

        return match ($sign) {
            '<' => $by < 0,
            '>' => $by > 0,
            '<=' => $by <= 0,
            '>=' => $by >= 0,
        };
    }

    private static function number(mixed $value, string $sign): int|float
    {
        return is_int($value) || is_float($value) ? $value : (is_string($value) && is_numeric(trim($value)) ? trim($value) + 0 : throw new Failed("\"{$sign}\" needs numbers, and found ".mb_strcut(Outputs::text($value) === '' ? 'nothing' : '"'.Outputs::text($value).'"', 0, 60)));
    }

    private function sum(): mixed
    {
        $left = $this->product();
        while (($sign = $this->is('+', '-')) !== null) {
            $right = $this->product();
            $left = $sign === '+' && is_string($left) && is_string($right) && ! (is_numeric($left) && is_numeric($right)) ? $left.$right : ($sign === '+' ? self::number($left, $sign) + self::number($right, $sign) : self::number($left, $sign) - self::number($right, $sign));
        }

        return $left;
    }

    private function product(): mixed
    {
        $left = $this->single();
        while (($sign = $this->is('*', '//', '/', '%')) !== null) {
            [$one, $two] = [self::number($left, $sign), self::number($this->single(), $sign)];
            if ($sign !== '*' && $two == 0) {
                throw new Failed('The expression divides by zero');
            }
            $left = match ($sign) {
                '*' => $one * $two,
                '/' => $one / $two,
                '//' => floor($one / $two),
                '%' => $one - $two * floor($one / $two),
            };
        }

        return $left;
    }

    private function single(): mixed
    {
        if (++$this->deep > 100) {
            throw new Failed('The expression is nested too deeply');
        }
        if (($sign = $this->is('-', '+')) !== null) {
            $value = self::number($this->single(), $sign);
            $this->deep--;

            return $sign === '-' ? -$value : $value;
        }
        if ($this->is('(') !== null) {
            $value = $this->any();
            $this->is(')') ?? throw new Failed('A ) is missing before '.$this->near());
        } elseif ($this->is('[') !== null) {
            $value = [];
            while ($this->is(']') === null) {
                $value[] = $this->any();
                if ($this->is(',') === null) {
                    $this->is(']') ?? throw new Failed('A ] is missing before '.$this->near());
                    break;
                }
            }
        } else {
            $token = $this->tokens[$this->at] ?? throw new Failed('Something is missing at the end of the expression');
            if ($token[0] === 'name') {
                throw new Failed(($this->tokens[$this->at + 1] ?? null) === ['op', '('] ? "Functions such as {$token[1]}() cannot be used in an expression" : "\"{$token[1]}\" means nothing here. Put a text in quotes, and what a block said in < >.");
            }
            $token[0] === 'value' || throw new Failed('A value is missing before '.$this->near());
            $value = $token[1];
            $this->at++;
        }
        while (true) {
            if ($this->is('[') !== null) {
                $key = $this->any();
                $this->is(']') ?? throw new Failed('A ] is missing before '.$this->near());
                if (is_int($key) && $key < 0 && is_array($value) && array_is_list($value)) {
                    $key += count($value);
                }
                $value = Outputs::into($value, [Outputs::text($key)])[1];
            } elseif ($this->is('.') !== null) {
                $token = $this->tokens[$this->at] ?? null;
                ($token[0] ?? null) === 'name' || throw new Failed('A name is missing after the point');
                $this->at++;
                $value = Outputs::into($value, [$token[1]])[1];
            } else {
                break;
            }
        }
        $this->deep--;

        return $value;
    }
}
