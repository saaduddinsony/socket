<?php

namespace Socket\Core\Rest;

use Socket\Core\Fail;

/** Reads the query language of PostgREST: select=, filters, order= and the rest. */
final class Grammar
{
    private int $at = 0;

    private function __construct(private string $text, private string $what) {}

    private static function fail(string $message, string $details = ''): Fail
    {
        return new Fail(400, 'PGRST100', $message, $details === '' ? null : $details);
    }

    private function wrong(): Fail
    {
        return self::fail("\"failed to parse {$this->what} ({$this->text})\" (line 1, column ".($this->at + 1).')', 'unexpected '.(isset($this->text[$this->at]) ? '"'.$this->text[$this->at].'"' : 'end of input'));
    }

    private function look(string $wanted): bool
    {
        return substr_compare($this->text, $wanted, $this->at, strlen($wanted)) === 0 && $this->at < strlen($this->text);
    }

    private function take(string $wanted): bool
    {
        if ($this->look($wanted)) {
            $this->at += strlen($wanted);

            return true;
        }

        return false;
    }

    private function space(): void
    {
        $this->at += strspn($this->text, " \t\n\r", $this->at);
    }

    private function name(string $stop = '.:,()!>-'): string
    {
        $this->space();
        if ($this->take('"')) {
            $end = strpos($this->text, '"', $this->at);
            if ($end === false) {
                throw $this->wrong();
            }
            $name = substr($this->text, $this->at, $end - $this->at);
            $this->at = $end + 1;

            return $name;
        }
        $start = $this->at;
        while ($this->at < strlen($this->text) && strpos($stop, $this->text[$this->at]) === false) {
            $this->at++;
        }
        // A "-" is part of a name unless it begins an arrow
        while ($this->at < strlen($this->text) && $this->text[$this->at] === '-' && ! $this->look('->') && strpos($stop, '-') !== false) {
            $this->at++;
            while ($this->at < strlen($this->text) && strpos($stop, $this->text[$this->at]) === false) {
                $this->at++;
            }
        }
        $name = trim(substr($this->text, $start, $this->at - $start));
        if ($name === '') {
            throw $this->wrong();
        }

        return $name;
    }

    // ------------------------------------------------------------------ select=

    /**
     * @return list<array> {t:'all'} | {t:'column',name,path,as,cast,agg,aggCast} | {t:'embed',name,as,hint,join,spread,items}
     */
    public static function select(string $text): array
    {
        if (trim($text) === '') {
            return [['t' => 'all']];
        }
        $reader = new self($text, 'select parameter');
        $items = $reader->items();
        if ($reader->at < strlen($text)) {
            throw $reader->wrong();
        }

        return $items;
    }

    private function items(): array
    {
        $items = [];
        $this->space();
        if ($this->look(')')) {
            return [];
        }
        do {
            $this->space();
            if ($this->take('*')) {
                $items[] = ['t' => 'all'];
            } elseif ($this->take('...')) {
                $items[] = ['spread' => true] + $this->embed($this->name(), null);
            } else {
                $name = $this->name();
                $as = null;
                if ($this->look(':') && ! $this->look('::')) {
                    $this->at++;
                    $as = $name;
                    $name = $this->name();
                }
                if ($this->look('!') || ($this->look('(') && $name !== 'count')) {
                    $items[] = $this->embed($name, $as);
                } else {
                    $items[] = $this->selected($name, $as);
                }
            }
            $this->space();
        } while ($this->take(','));

        return $items;
    }

    private function selected(string $name, ?string $as): array
    {
        $item = ['t' => 'column', 'name' => $name, 'path' => [], 'as' => $as, 'cast' => null, 'agg' => null, 'aggCast' => null];
        // An app may also write count without the brackets. A column of that name goes first.
        $brackets = $name === 'count' && $this->take('()');
        if ($brackets || ($name === 'count' && ! $this->look('->') && ! $this->look('.'))) {
            $item['name'] = $brackets ? null : 'count';
            $item['agg'] = 'count';
            if ($this->take('::')) {
                $item['aggCast'] = $this->type();
            }

            return $item;
        }
        $item['path'] = $this->path();
        if ($this->take('::')) {
            $item['cast'] = $this->type();
        }
        if ($this->take('.')) {
            $agg = $this->name('(');
            if (! in_array($agg, ['sum', 'avg', 'min', 'max', 'count'], true) || ! $this->take('()')) {
                throw $this->wrong();
            }
            $item['agg'] = $agg;
            if ($this->take('::')) {
                $item['aggCast'] = $this->type();
            }
        }

        return $item;
    }

    private function type(): string
    {
        $type = $this->name(',).');
        if (! preg_match('/^[a-zA-Z_][a-zA-Z0-9_ ]*(\[\])?$/', $type)) {
            throw $this->wrong();
        }

        return $type;
    }

    /** @return list<array{0:string,1:string}> arrows and keys of a path into JSON */
    private function path(): array
    {
        $path = [];
        while ($this->look('->')) {
            $arrow = $this->take('->>') ? '->>' : ($this->take('->') ? '->' : '');
            $path[] = [$arrow, $this->name('.:,()->')];
            if ($arrow === '->>') {
                break;
            }
        }

        return $path;
    }

    private function embed(string $name, ?string $as): array
    {
        $item = ['t' => 'embed', 'name' => $name, 'as' => $as, 'hint' => null, 'join' => 'left', 'spread' => false, 'items' => []];
        while ($this->take('!')) {
            $word = $this->name();
            if ($word === 'inner' || $word === 'left') {
                $item['join'] = $word;
            } else {
                $item['hint'] = $word;
            }
        }
        if (! $this->take('(')) {
            throw $this->wrong();
        }
        $item['items'] = $this->items();
        if (! $this->take(')')) {
            throw $this->wrong();
        }

        return $item;
    }

    // ------------------------------------------------------------------ order=

    /** @return list<array{name:string,path:array,rel:?string,desc:bool,nulls:?string}> */
    public static function order(string $text): array
    {
        $reader = new self($text, 'order');
        $items = [];
        do {
            $name = $reader->name();
            $rel = null;
            if ($reader->take('(')) {
                $rel = $name;
                $name = $reader->name();
                $path = $reader->path();
                if (! $reader->take(')')) {
                    throw $reader->wrong();
                }
            } else {
                $path = $reader->path();
            }
            $item = ['name' => $name, 'path' => $path, 'rel' => $rel, 'desc' => false, 'nulls' => null];
            while ($reader->take('.')) {
                $word = $reader->name('.,');
                match ($word) {
                    'asc' => $item['desc'] = false,
                    'desc' => $item['desc'] = true,
                    'nullsfirst' => $item['nulls'] = 'first',
                    'nullslast' => $item['nulls'] = 'last',
                    default => throw $reader->wrong(),
                };
            }
            $items[] = $item;
        } while ($reader->take(','));
        if ($reader->at < strlen($text)) {
            throw $reader->wrong();
        }

        return $items;
    }

    // ------------------------------------------------------------------ filters

    public const OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch', 'in', 'is', 'isdistinct', 'fts', 'plfts', 'phfts', 'wfts', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj'];

    /** @return array{name:string,path:array} the column that a filter's name stands for */
    public static function field(string $text): array
    {
        $reader = new self($text, 'filter');
        $name = $reader->name('.:,()->');
        $path = $reader->path();
        if ($reader->at < strlen($text)) {
            throw $reader->wrong();
        }

        return ['name' => $name, 'path' => $path];
    }

    /** @return array{not:bool,op:string,mod:?string,value:string} */
    public static function filter(string $text): array
    {
        $reader = new self($text, 'filter');
        $test = $reader->operator();
        $test['value'] = substr($text, $reader->at);

        return $test;
    }

    private function operator(): array
    {
        $not = $this->take('not.');
        $start = $this->at;
        $this->at += strcspn($this->text, '.(', $this->at);
        $op = substr($this->text, $start, $this->at - $start);
        if (! in_array($op, self::OPERATORS, true)) {
            $this->at = $start;
            throw $this->wrong();
        }
        $mod = null;
        if ($this->take('(')) {
            $mod = $this->name(')');
            if (! $this->take(')')) {
                throw $this->wrong();
            }
        }
        if (! $this->take('.')) {
            throw $this->wrong();
        }

        return ['not' => $not, 'op' => $op, 'mod' => $mod, 'value' => ''];
    }

    /** or=(...) and and=(...). @return array{t:'or'|'and',not:bool,items:list<array>} */
    public static function logic(string $kind, bool $not, string $text): array
    {
        $reader = new self($text, 'logic tree');
        $node = $reader->tree($kind, $not);
        $reader->space();
        if ($reader->at < strlen($text)) {
            throw $reader->wrong();
        }

        return $node;
    }

    private function tree(string $kind, bool $not): array
    {
        $this->space();
        if (! $this->take('(')) {
            throw $this->wrong();
        }
        $items = [];
        do {
            $this->space();
            $start = $this->at;
            $inner = $this->take('not.');
            if (($this->take('or(') || $this->take('or (')) && $this->at--) {
                $items[] = $this->tree('or', $inner);
            } elseif (($this->take('and(') || $this->take('and (')) && $this->at--) {
                $items[] = $this->tree('and', $inner);
            } else {
                $this->at = $start;
                $name = $this->name('.:,()->');
                $path = $this->path();
                if (! $this->take('.')) {
                    throw $this->wrong();
                }
                $items[] = ['t' => 'test', 'name' => $name, 'path' => $path] + ['test' => ['value' => null] + $this->operator()];
                $items[count($items) - 1]['test']['value'] = $this->treeValue();
            }
            $this->space();
        } while ($this->take(','));
        if (! $this->take(')')) {
            throw $this->wrong();
        }

        return ['t' => $kind, 'not' => $not, 'items' => $items];
    }

    /** A value inside or=(): up to the next comma or bracket, unless it is quoted or is a list itself */
    private function treeValue(): string
    {
        if ($this->look('"')) {
            return $this->quoted();
        }
        if ($this->look('(') || $this->look('{') || $this->look('[')) {
            // A list, an array, a range or JSON: up to the bracket that closes it
            $start = $this->at;
            $depth = 0;
            for (; $this->at < strlen($this->text); $this->at++) {
                $char = $this->text[$this->at];
                if ($char === '"') {
                    $this->at++;
                    while ($this->at < strlen($this->text) && $this->text[$this->at] !== '"') {
                        $this->at += $this->text[$this->at] === '\\' ? 2 : 1;
                    }
                } elseif (strpos('({[', $char) !== false) {
                    $depth++;
                } elseif (strpos(')}]', $char) !== false && --$depth === 0) {
                    $this->at++;

                    return substr($this->text, $start, $this->at - $start);
                }
            }
            throw $this->wrong();
        }
        $start = $this->at;
        $this->at += strcspn($this->text, ',)', $this->at);

        return substr($this->text, $start, $this->at - $start);
    }

    private function quoted(): string
    {
        $this->at++;
        $value = '';
        for (; $this->at < strlen($this->text); $this->at++) {
            $char = $this->text[$this->at];
            if ($char === '\\' && $this->at + 1 < strlen($this->text)) {
                $value .= $this->text[++$this->at];
            } elseif ($char === '"') {
                $this->at++;

                return $value;
            } else {
                $value .= $char;
            }
        }
        throw $this->wrong();
    }

    /** @return list<string> the values of in.(a,"b,c") */
    public static function values(string $text): array
    {
        $reader = new self($text, 'filter');
        if (! $reader->take('(')) {
            throw $reader->wrong();
        }
        $values = [];
        if ($reader->take(')')) {
            return [];
        }
        do {
            if ($reader->look('"')) {
                $values[] = $reader->quoted();
            } else {
                $start = $reader->at;
                $reader->at += strcspn($text, ',)', $reader->at);
                $values[] = substr($text, $start, $reader->at - $start);
            }
        } while ($reader->take(','));
        if (! $reader->take(')')) {
            throw $reader->wrong();
        }

        return $values;
    }
}
