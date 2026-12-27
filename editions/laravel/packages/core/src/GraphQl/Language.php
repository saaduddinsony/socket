<?php

namespace Socket\Core\GraphQl;

/**
 * Reads a GraphQL document into arrays.
 *
 * A field is {t:'field', key, name, args, dirs, sel}, a fragment in place {t:'inline', on, dirs, sel}
 * and a named one {t:'spread', name, dirs}. A value is {k:'var'|'int'|'float'|'string'|'bool'|'null'|'enum'|'list'|'object', v}.
 */
final class Language
{
    /** A query of this many words is not one that a person or a library writes */
    private const MOST = 20_000;

    private const DEPTH = 60;

    /** @var list<array{0:string,1:string}> kind and text: name, int, float, string, sign, end */
    private array $words = [];

    private int $at = 0;

    private int $depth = 0;

    private function __construct(string $text)
    {
        $this->cut($text);
    }

    /** @return array{operations:list<array>,fragments:array<string,array>} */
    public static function document(string $text): array
    {
        $reader = new self($text);
        $document = ['operations' => [], 'fragments' => []];
        while ($reader->words[$reader->at][0] !== 'end') {
            if ($reader->isName('fragment')) {
                $reader->at++;
                $name = $reader->name();
                if ($name === 'on') {
                    throw new Problem('Syntax error: a fragment cannot be called "on"');
                }
                $reader->need('on');
                $on = $reader->name();
                $reader->directives();
                if (isset($document['fragments'][$name])) {
                    throw new Problem("There can be only one fragment named \"{$name}\"");
                }
                $document['fragments'][$name] = ['on' => $on, 'sel' => $reader->selections()];
            } else {
                $document['operations'][] = $reader->operation();
            }
        }
        if ($document['operations'] === []) {
            throw new Problem('The document holds no operation');
        }

        return $document;
    }

    // ------------------------------------------------------------------ words

    private function cut(string $text): void
    {
        if (! mb_check_encoding($text, 'UTF-8')) {
            throw new Problem('Syntax error: the query is not UTF-8');
        }
        $length = strlen($text);
        $at = 0;
        while (true) {
            $at += strspn($text, " \t\r\n,\u{FEFF}", $at);
            if ($at >= $length) {
                break;
            }
            $sign = $text[$at];
            if ($sign === '#') {
                $at += strcspn($text, "\r\n", $at);

                continue;
            }
            if (count($this->words) >= self::MOST) {
                throw new Problem('The query is too long');
            }
            if ($sign === '"') {
                $this->words[] = ['string', $this->string($text, $at)];
            } elseif (substr_compare($text, '...', $at, 3) === 0) {
                $this->words[] = ['sign', '...'];
                $at += 3;
            } elseif (str_contains('!$&()[]{}:=@|', $sign)) {
                $this->words[] = ['sign', $sign];
                $at++;
            } elseif (preg_match('/\G[_A-Za-z][_0-9A-Za-z]*/', $text, $m, 0, $at)) {
                $this->words[] = ['name', $m[0]];
                $at += strlen($m[0]);
            } elseif (preg_match('/\G-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?(?![_A-Za-z0-9.])/', $text, $m, 0, $at)) {
                $this->words[] = [($m[1] ?? '') === '' && ($m[2] ?? '') === '' ? 'int' : 'float', $m[0]];
                $at += strlen($m[0]);
            } else {
                throw new Problem('Syntax error: unexpected character '.json_encode(mb_substr(substr($text, $at, 8), 0, 1), JSON_UNESCAPED_UNICODE));
            }
        }
        $this->words[] = ['end', ''];
    }

    private function string(string $text, int &$at): string
    {
        if (substr_compare($text, '"""', $at, 3) === 0) {
            if (! preg_match('/\G"""((?:\\\\"""|(?!""").)*+)"""/s', $text, $m, 0, $at)) {
                throw new Problem('Syntax error: a string has no end');
            }
            $at += strlen($m[0]);

            return self::block(str_replace('\\"""', '"""', $m[1]));
        }
        if (! preg_match('/\G"((?:[^"\\\\\r\n]|\\\\.)*+)"/', $text, $m, 0, $at)) {
            throw new Problem('Syntax error: a string has no end');
        }
        $at += strlen($m[0]);
        $value = json_decode(preg_replace_callback('/\\\\u\{([0-9A-Fa-f]{1,6})\}|[\x00-\x1f]/', fn ($c) => isset($c[1]) ? substr(json_encode(mb_chr((int) hexdec($c[1]), 'UTF-8') ?: '?'), 1, -1) : sprintf('\\u%04x', ord($c[0])), "\"{$m[1]}\""));

        return is_string($value) ? $value : throw new Problem('Syntax error: a string holds an escape that does not exist');
    }

    /** What stands before every line of a block string is not part of it */
    private static function block(string $text): string
    {
        $lines = preg_split('/\r\n|\r|\n/', $text);
        $indent = null;
        foreach (array_slice($lines, 1) as $line) {
            $space = strspn($line, " \t");
            if ($space < strlen($line)) {
                $indent = min($indent ?? $space, $space);
            }
        }
        foreach ($lines as $index => $line) {
            $lines[$index] = $index === 0 ? $line : substr($line, $indent ?? 0);
        }
        while ($lines !== [] && trim($lines[0]) === '') {
            array_shift($lines);
        }
        while ($lines !== [] && trim(end($lines)) === '') {
            array_pop($lines);
        }

        return implode("\n", $lines);
    }

    private function wrong(): Problem
    {
        [$kind, $text] = $this->words[$this->at];

        return new Problem('Syntax error: unexpected '.($kind === 'end' ? 'end of the query' : '"'.mb_substr($text, 0, 40).'"'));
    }

    private function isName(string $name): bool
    {
        return $this->words[$this->at] === ['name', $name];
    }

    private function name(): string
    {
        [$kind, $text] = $this->words[$this->at];
        if ($kind !== 'name') {
            throw $this->wrong();
        }
        $this->at++;

        return $text;
    }

    private function need(string $name): void
    {
        if ($this->name() !== $name) {
            $this->at--;
            throw $this->wrong();
        }
    }

    private function take(string $sign): bool
    {
        if ($this->words[$this->at] === ['sign', $sign]) {
            $this->at++;

            return true;
        }

        return false;
    }

    private function sign(string $sign): void
    {
        if (! $this->take($sign)) {
            throw $this->wrong();
        }
    }

    private function deeper(): void
    {
        if (++$this->depth > self::DEPTH) {
            throw new Problem('The query is nested too deeply');
        }
    }

    // ------------------------------------------------------------------ operations

    private function operation(): array
    {
        $operation = ['kind' => 'query', 'name' => null, 'vars' => [], 'dirs' => []];
        if ($this->words[$this->at] !== ['sign', '{']) {
            $operation['kind'] = $this->name();
            if (! in_array($operation['kind'], ['query', 'mutation', 'subscription'], true)) {
                $this->at--;
                throw $this->wrong();
            }
            if ($this->words[$this->at][0] === 'name') {
                $operation['name'] = $this->name();
            }
            if ($this->take('(')) {
                do {
                    $this->sign('$');
                    $name = $this->name();
                    $this->sign(':');
                    $var = ['type' => $this->type()];
                    if ($this->take('=')) {
                        $var['default'] = $this->value(true);
                    }
                    $this->directives();
                    if (isset($operation['vars'][$name])) {
                        throw new Problem("There can be only one variable named \"\${$name}\"");
                    }
                    $operation['vars'][$name] = $var;
                } while (! $this->take(')'));
            }
            $operation['dirs'] = $this->directives();
        }
        $operation['sel'] = $this->selections();

        return $operation;
    }

    /** As it is written, such as "[Int!]!" */
    private function type(): string
    {
        if ($this->take('[')) {
            $this->deeper();
            $type = '['.$this->type().']';
            $this->depth--;
            $this->sign(']');
        } else {
            $type = $this->name();
        }

        return $type.($this->take('!') ? '!' : '');
    }

    /** @return list<array{name:string,args:array<string,array>}> */
    private function directives(): array
    {
        $list = [];
        while ($this->take('@')) {
            $list[] = ['name' => $this->name(), 'args' => $this->arguments()];
        }

        return $list;
    }

    /** @return array<string,array> */
    private function arguments(): array
    {
        $args = [];
        if ($this->take('(')) {
            do {
                $name = $this->name();
                $this->sign(':');
                if (isset($args[$name])) {
                    throw new Problem("There can be only one argument named \"{$name}\"");
                }
                $args[$name] = $this->value(false);
            } while (! $this->take(')'));
        }

        return $args;
    }

    private function selections(): array
    {
        $this->sign('{');
        $this->deeper();
        $list = [];
        do {
            if ($this->take('...')) {
                if ($this->words[$this->at][0] === 'name' && ! $this->isName('on')) {
                    $list[] = ['t' => 'spread', 'name' => $this->name(), 'dirs' => $this->directives()];

                    continue;
                }
                $on = null;
                if ($this->isName('on')) {
                    $this->at++;
                    $on = $this->name();
                }
                $list[] = ['t' => 'inline', 'on' => $on, 'dirs' => $this->directives(), 'sel' => $this->selections()];

                continue;
            }
            $key = $name = $this->name();
            if ($this->take(':')) {
                $name = $this->name();
            }
            $list[] = ['t' => 'field', 'key' => $key, 'name' => $name, 'args' => $this->arguments(), 'dirs' => $this->directives(), 'sel' => $this->words[$this->at] === ['sign', '{'] ? $this->selections() : null];
        } while (! $this->take('}'));
        $this->depth--;

        return $list;
    }

    private function value(bool $constant): array
    {
        [$kind, $text] = $this->words[$this->at];
        $this->at++;
        if (in_array($kind, ['int', 'float', 'string'], true)) {
            return ['k' => $kind, 'v' => $text];
        }
        if ($kind === 'name') {
            return match ($text) {
                'true', 'false' => ['k' => 'bool', 'v' => $text === 'true'],
                'null' => ['k' => 'null', 'v' => null],
                default => ['k' => 'enum', 'v' => $text],
            };
        }
        if ($kind === 'sign' && $text === '$' && ! $constant) {
            return ['k' => 'var', 'v' => $this->name()];
        }
        if ($kind === 'sign' && ($text === '[' || $text === '{')) {
            $this->deeper();
            $items = [];
            while (! $this->take($text === '[' ? ']' : '}')) {
                if ($text === '[') {
                    $items[] = $this->value($constant);
                } else {
                    $name = $this->name();
                    $this->sign(':');
                    if (isset($items[$name])) {
                        throw new Problem("There can be only one input field named \"{$name}\"");
                    }
                    $items[$name] = $this->value($constant);
                }
            }
            $this->depth--;

            return ['k' => $text === '[' ? 'list' : 'object', 'v' => $items];
        }
        $this->at--;
        throw $this->wrong();
    }
}
