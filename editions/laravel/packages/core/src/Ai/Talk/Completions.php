<?php

namespace Socket\Core\Ai\Talk;

use Socket\Core\Ai\LlmError;

/** Chat Completions, as Google and OpenRouter have them */
final class Completions extends Talk
{
    /** @var array<int,array> calls as they came, with whatever else the provider put there, such as Gemini's signature of a thought */
    private array $parts = [];

    private array $details = [];

    public function __construct(string $name, \Closure $on, private string $provider)
    {
        parent::__construct($name, $on);
    }

    public function request(string $key, string $system, array $messages, array $tools, array $options): array
    {
        $list = $system === '' ? [] : [['role' => 'system', 'content' => $system]];
        foreach ($messages as $message) {
            $list[] = match ($message['role']) {
                'tool' => ['role' => 'tool', 'tool_call_id' => $message['id'], 'content' => $message['content']],
                'assistant' => $message['raw']['data'][0] ?? ['role' => 'assistant', 'content' => $message['content']] + (($message['calls'] ?? []) === [] ? [] : ['tool_calls' => array_map(fn ($call) => [
                    'id' => $call['id'], 'type' => 'function', 'function' => ['name' => $call['name'], 'arguments' => json_encode(self::object($call['arguments']), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)],
                ], $message['calls'])]),
                default => ['role' => 'user', 'content' => ($message['files'] ?? []) === [] ? $message['content'] : [
                    ...array_map(fn ($file) => str_starts_with($file['type'], 'image/') ? ['type' => 'image_url', 'image_url' => ['url' => self::inline($file)]] : ['type' => 'file', 'file' => ['filename' => $file['name'], 'file_data' => self::inline($file)]], $message['files']),
                    ['type' => 'text', 'text' => $message['content']],
                ]],
            };
        }
        $body = ['model' => $this->name, 'stream' => true, 'stream_options' => ['include_usage' => true], 'messages' => $list];
        if ($tools !== []) {
            $body['tools'] = array_map(fn ($tool) => ['type' => 'function', 'function' => ['name' => $tool['name'], 'description' => $tool['description'], 'parameters' => self::schema($tool['input_schema'])]], $tools);
            ($options['quiet'] ?? false) && $body['tool_choice'] = 'none';
        }
        if (isset($options['effort'])) {
            $this->provider === 'openrouter' ? $body['reasoning'] = ['effort' => $options['effort']] : $body['reasoning_effort'] = ['xhigh' => 'high', 'max' => 'high'][$options['effort']] ?? $options['effort'];
        }
        foreach (['temperature' => 'temperature', 'max_tokens' => 'max_tokens', 'response_format' => 'response_format'] as $option => $field) {
            isset($options[$option]) && $body[$field] = $options[$option];
        }

        return [$this->provider === 'google' ? '/v1beta/openai/chat/completions' : '/api/v1/chat/completions', ['authorization' => "Bearer {$key}"], $body];
    }

    public function event(array $data): void
    {
        if (isset($data['error'])) {
            throw new LlmError(is_string($data['error']['message'] ?? null) ? $data['error']['message'] : 'The provider reported an error', 0, in_array($data['error']['code'] ?? 0, [429, 500, 502, 503, 504], true));
        }
        if (is_array($usage = $data['usage'] ?? null)) {
            $this->usage = array_filter([
                'prompt_tokens' => $usage['prompt_tokens'] ?? null, 'completion_tokens' => $usage['completion_tokens'] ?? null, 'total_tokens' => $usage['total_tokens'] ?? null,
                'reasoning_tokens' => $usage['completion_tokens_details']['reasoning_tokens'] ?? null, 'cached_tokens' => $usage['prompt_tokens_details']['cached_tokens'] ?? null,
            ], fn ($count) => $count !== null);
        }
        $choice = $data['choices'][0] ?? null;
        if ($choice === null) {
            return;
        }
        $delta = $choice['delta'] ?? [];
        $this->say('reasoning', is_string($delta['reasoning'] ?? null) ? $delta['reasoning'] : (is_string($delta['reasoning_content'] ?? null) ? $delta['reasoning_content'] : ''));
        $this->say('content', is_string($delta['content'] ?? null) ? $delta['content'] : '');
        array_push($this->details, ...(is_array($delta['reasoning_details'] ?? null) ? $delta['reasoning_details'] : []));
        foreach ($delta['tool_calls'] ?? [] as $part) {
            // Gemini sends whole calls, all with the number 0 or none
            $at = $part['index'] ?? count($this->parts);
            if (isset($this->parts[$at], $part['id']) && $part['id'] !== '' && $this->parts[$at]['id'] !== $part['id']) {
                $at = count($this->parts);
            }
            $known = $this->parts[$at] ?? ['id' => $part['id'] ?? '', 'type' => 'function', 'function' => ['name' => '', 'arguments' => '']];
            $known['function']['name'] .= $part['function']['name'] ?? '';
            $known['function']['arguments'] .= $part['function']['arguments'] ?? '';
            $this->parts[$at] = $known + array_diff_key($part, ['index' => 1]);
        }
        if (isset($choice['finish_reason'])) {
            $this->ended = true;
            $this->cut = $choice['finish_reason'] === 'length';
            if ($choice['finish_reason'] === 'content_filter') {
                throw new LlmError('The model declined to answer this');
            }
        }
    }

    public function result(string $model): array
    {
        foreach ($this->cut ? [] : $this->parts as $at => $part) {
            $part['id'] !== '' || $this->parts[$at]['id'] = $part['id'] = "call_{$at}_".bin2hex(random_bytes(4));
            $this->call($part['id'], $part['function']['name'], $part['function']['arguments']);
        }

        return parent::result($model);
    }

    protected function raw(): array
    {
        return [['role' => 'assistant', 'content' => $this->content] + ($this->calls === [] ? [] : ['tool_calls' => array_values($this->parts)]) + ($this->details === [] ? [] : ['reasoning_details' => $this->details])];
    }
}
