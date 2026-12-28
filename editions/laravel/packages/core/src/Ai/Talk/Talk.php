<?php

namespace Socket\Core\Ai\Talk;

use Socket\Core\Ai\LlmError;

/** One question to a model in the words of its provider, and the answer put together from its events */
abstract class Talk
{
    protected string $content = '';

    protected string $reasoning = '';

    /** @var list<array{id:string,name:string,arguments:array}> */
    protected array $calls = [];

    /** @var array<string,int> */
    protected array $usage = [];

    /** The answer was longer than allowed */
    protected bool $cut = false;

    /** The provider said that it was done */
    protected bool $ended = false;

    /** @param \Closure(string,string):void $on */
    public function __construct(protected string $name, protected \Closure $on) {}

    /** @return array{0:string,1:array<string,string>,2:array} path, headers and body */
    abstract public function request(string $key, string $system, array $messages, array $tools, array $options): array;

    /** @param array{type:string,data:string,name:string} $file */
    protected static function inline(array $file): string
    {
        return "data:{$file['type']};base64,".base64_encode($file['data']);
    }

    abstract public function event(array $data): void;

    /** @return array what the provider wants to get back word for word */
    abstract protected function raw(): array;

    /** @return ?array the options without what the model refuses, or null when nothing of it can go */
    public function without(LlmError $error, array $options): ?array
    {
        if ($error->status !== 400) {
            return null;
        }
        $text = strtolower($error->getMessage());
        foreach (['temperature' => ['temperature'], 'effort' => ['effort', 'reasoning', 'thinking'], 'summary' => ['summary']] as $option => $words) {
            if (($option === 'summary' ? ! isset($options['no_summary']) : isset($options[$option])) && array_filter($words, fn ($word) => str_contains($text, $word)) !== []) {
                return $option === 'summary' ? $options + ['no_summary' => true] : array_diff_key($options, [$option => 1]);
            }
        }
        if (! isset($options['max_tokens']) && preg_match('/max_(?:output_|completion_)?tokens\D{0,60}?(\d{4,6})\D+(\d{4,6})/', $text, $m)) {
            // "max_tokens: 64000 > 32000, which is the maximum"
            return ['max_tokens' => min((int) $m[1], (int) $m[2])] + $options;
        }

        return null;
    }

    public function result(string $model): array
    {
        if (! $this->ended) {
            throw new LlmError('The provider ended the answer in the middle', 0, true);
        }
        $this->usage['total_tokens'] ??= ($this->usage['prompt_tokens'] ?? 0) + ($this->usage['completion_tokens'] ?? 0);

        return ['content' => $this->content, 'reasoning' => $this->reasoning, 'calls' => $this->calls, 'raw' => ['model' => $model, 'data' => $this->raw()], 'usage' => $this->usage, 'cut' => $this->cut];
    }

    protected function say(string $kind, string $piece): void
    {
        if ($piece !== '') {
            $kind === 'content' ? $this->content .= $piece : $this->reasoning .= $piece;
            ($this->on)($kind, $piece);
        }
    }

    protected function call(string $id, string $name, string $arguments): void
    {
        $given = trim($arguments) === '' ? [] : json_decode($arguments, true, 128, JSON_BIGINT_AS_STRING);
        // The model hears that it wrote something else than an object
        $this->calls[] = ['id' => $id, 'name' => $name, 'arguments' => is_array($given) ? $given : [], 'broken' => ! is_array($given)];
    }

    /** An empty schema has to be an object, not a list */
    protected static function schema(array $schema): array
    {
        $schema += ['type' => 'object'];
        if (($schema['properties'] ?? []) === []) {
            $schema['properties'] = new \stdClass;
        }

        return $schema;
    }

    protected static function object(array $value): object|array
    {
        return $value === [] ? new \stdClass : $value;
    }
}
