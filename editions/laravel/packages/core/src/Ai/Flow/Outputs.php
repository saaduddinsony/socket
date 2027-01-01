<?php

namespace Socket\Core\Ai\Flow;

use Socket\Core\Ai\Sessions;

/**
 * What the blocks of one run have said, and the words that point at it: <Agent 1.output>,
 * <agent_1.output.field> and {{variables.name}}. A block is named by its id or by its name.
 */
final class Outputs
{
    /** @var array<string,array> id => what it said */
    public array $all = [];

    /** @var array<string,true> ids of blocks that this run went past */
    public array $passed = [];

    /** @var array<string,mixed> values that wait for their place in some JSON */
    private array $put = [];

    /** @var array<string,string> what a block may be called => its id */
    public array $names = [];

    /** @param list<array> $blocks @param array<string,mixed> $variables */
    public function __construct(array $blocks, public array $variables)
    {
        foreach (array_reverse($blocks) as $block) {
            // The first of two with the same name is meant
            $block['name'] !== '' && $this->names[$block['name']] = $block['id'];
        }
        foreach ($blocks as $block) {
            $this->names[$block['id']] = $block['id'];
        }
        uksort($this->names, fn ($one, $two) => strlen((string) $two) <=> strlen((string) $one));
    }

    /** The block that these words begin with, and what follows its name. @return ?array{0:string,1:list<string>} */
    public function named(string $words): ?array
    {
        $words = trim($words);
        foreach ($this->names as $name => $id) {
            $name = (string) $name;
            if (str_starts_with($words, "{$name}.") && strlen($words) > strlen($name) + 1) {
                return [$id, explode('.', substr($words, strlen($name) + 1))];
            }
        }

        return null;
    }

    /** @return array{0:bool,1:mixed} whether there is something to say, and what */
    public function find(string $words): array
    {
        $to = $this->named($words);
        if ($to === null) {
            return [false, null];
        }
        [$id, $path] = $to;
        if (! array_key_exists($id, $this->all)) {
            // A way that was not taken has nothing to say. A block that comes later is a mistake, and stays to be seen.
            return [isset($this->passed[$id]), null];
        }

        return self::into($this->all[$id], $path);
    }

    /** @param list<string> $path @return array{0:bool,1:mixed} */
    public static function into(mixed $value, array $path): array
    {
        foreach ($path as $step) {
            if (is_string($value) && preg_match('/^\s*[\[{]/', $value)) {
                // A model that was asked for JSON answers with a text
                $value = json_decode($value, true) ?? $value;
            }
            if ($value instanceof \stdClass) {
                $value = (array) $value;
            }
            if (! is_array($value) || ! array_key_exists($step, $value)) {
                return [false, null];
            }
            $value = $value[$step];
        }

        return [true, $value];
    }

    public static function text(mixed $value): string
    {
        return match (true) {
            $value === null => '',
            is_string($value) => $value,
            is_bool($value) => $value ? 'true' : 'false',
            default => Sessions::json($value),
        };
    }

    /** What the block that said this hands on */
    public static function main(array $said): mixed
    {
        return array_key_exists('output', $said) ? $said['output'] : ($said['route'] ?? null);
    }

    private const WORDS = '/<([^<>\r\n]{1,400})>|\{\{\s*variables\.([^{}\r\n]{1,400}?)\s*\}\}/';

    /** A text with every reference replaced. One that is a reference and nothing else keeps what kind of value it is. */
    public function fill(string $text): mixed
    {
        if (preg_match(self::WORDS, trim($text), $m) && $m[0] === trim($text)) {
            [$found, $value] = $this->word($m);

            return $found ? $value : $text;
        }

        return (string) preg_replace_callback(self::WORDS, function ($m) {
            [$found, $value] = $this->word($m);

            return $found ? self::text($value) : $m[0];
        }, $text);
    }

    private function word(array $m): array
    {
        if (($m[2] ?? '') === '') {
            return $this->find($m[1]);
        }

        return array_key_exists($m[2], $this->variables) ? [true, $this->variables[$m[2]]] : self::into($this->variables, explode('.', $m[2]));
    }

    /** The same in every text of a value, however deep */
    public function deep(mixed $value): mixed
    {
        if ($value instanceof \stdClass) {
            $made = new \stdClass;
            foreach ((array) $value as $name => $one) {
                $made->{Outputs::text($this->fill((string) $name))} = $this->deep($one);
            }

            return $made;
        }

        return match (true) {
            is_string($value) => array_key_exists($value, $this->put) ? $this->put[$value] : $this->fill($value),
            is_array($value) => array_map($this->deep(...), $value),
            default => $value,
        };
    }

    /**
     * JSON that somebody wrote with references in it. They are put in as values and never as pieces of JSON,
     * so what a block said cannot close a quote and add fields of its own.
     *
     * @return array{0:bool,1:mixed} whether it is JSON at all
     */
    public function json(string $text): array
    {
        if (trim($text) === '') {
            return [true, null];
        }
        $value = json_decode($text, false, 200, JSON_BIGINT_AS_STRING);
        if (json_last_error() !== JSON_ERROR_NONE) {
            // A reference may stand where a value goes, without quotes
            $mark = bin2hex(random_bytes(12));
            $marked = '';
            $inside = false;
            for ($at = 0, $end = strlen($text); $at < $end; $at++) {
                $sign = $text[$at];
                if ($inside && $sign === '\\') {
                    $marked .= $sign.($text[++$at] ?? '');

                    continue;
                }
                if (! $inside && in_array($sign, ['<', '{'], true) && preg_match('/\\G(?:'.substr(self::WORDS, 1, -1).')/', $text, $m, 0, $at)) {
                    [$found, $what] = $this->word($m);
                    if ($found) {
                        // What it said is put in after the reading, so that no reference in it is followed
                        $this->put["{$mark}-".count($this->put)] = $what;
                        $marked .= '"'.array_key_last($this->put).'"';
                        $at += strlen($m[0]) - 1;

                        continue;
                    }
                }
                $sign === '"' && $inside = ! $inside;
                $marked .= $sign;
            }
            $value = json_decode($marked, false, 200, JSON_BIGINT_AS_STRING);
            if (json_last_error() !== JSON_ERROR_NONE) {
                return [false, null];
            }
        }

        $value = $this->deep($value);
        $this->put = [];

        return [true, $value];
    }
}
