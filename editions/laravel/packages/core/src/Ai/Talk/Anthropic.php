<?php

namespace Socket\Core\Ai\Talk;

use Socket\Core\Ai\Llm;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Models;

final class Anthropic extends Talk
{
    /** @var array<int,array> */
    private array $blocks = [];

    /** @var array<int,string> the arguments of a call, as text that grows */
    private array $inputs = [];

    public function request(string $key, string $system, array $messages, array $tools, array $options): array
    {
        $list = [];
        foreach ($messages as $message) {
            $role = $message['role'] === 'assistant' ? 'assistant' : 'user';
            $blocks = match ($message['role']) {
                'tool' => [['type' => 'tool_result', 'tool_use_id' => $message['id'], 'content' => $message['content'] === '' ? '(nothing)' : $message['content']] + (empty($message['failed']) ? [] : ['is_error' => true])],
                'assistant' => isset($message['raw']) ? array_map(fn ($block) => $block['type'] === 'tool_use' ? ['input' => self::object($block['input'])] + $block : $block, $message['raw']['data']) : [
                    ...(trim($message['content']) === '' ? [] : [['type' => 'text', 'text' => $message['content']]]),
                    ...array_map(fn ($call) => ['type' => 'tool_use', 'id' => $call['id'], 'name' => $call['name'], 'input' => self::object($call['arguments'])], $message['calls'] ?? []),
                ],
                default => [
                    ...array_map(fn ($file) => ['type' => str_starts_with($file['type'], 'image/') ? 'image' : 'document', 'source' => ['type' => 'base64', 'media_type' => $file['type'], 'data' => base64_encode($file['data'])]], $message['files'] ?? []),
                    ['type' => 'text', 'text' => $message['content']],
                ],
            };
            if ($blocks === []) {
                continue;
            }
            // All results of one turn go back in one message
            $last = array_key_last($list);
            $last !== null && $list[$last]['role'] === $role ? array_push($list[$last]['content'], ...$blocks) : $list[] = ['role' => $role, 'content' => $blocks];
        }
        $body = ['model' => $this->name, 'max_tokens' => $options['max_tokens'] ?? Models::longest($this->name), 'stream' => true, 'cache_control' => ['type' => 'ephemeral'], 'messages' => $list]
            + ($system === '' ? [] : ['system' => $system])
            + ($tools === [] ? [] : ['tools' => array_map(fn ($tool) => ['name' => $tool['name'], 'description' => $tool['description'], 'input_schema' => self::schema($tool['input_schema'])], $tools)])
            + ($tools !== [] && ($options['quiet'] ?? false) ? ['tool_choice' => ['type' => 'none']] : [])
            + Models::claudeOptions($this->name, $options['effort'] ?? null, $options['temperature'] ?? null);
        $format = $options['response_format'] ?? null;
        if (($format['type'] ?? null) === 'json_schema') {
            $body['output_config'] = ($body['output_config'] ?? []) + ['format' => ['type' => 'json_schema', 'schema' => $format['json_schema']['schema'] ?? $format['schema'] ?? []]];
        }

        return ['/v1/messages', ['x-api-key' => $key, 'anthropic-version' => Llm::CLAUDE_VERSION], $body];
    }

    public function event(array $data): void
    {
        $at = (int) ($data['index'] ?? 0);
        switch ($data['type'] ?? '') {
            case 'message_start':
                $this->count($data['message']['usage'] ?? []);
                break;
            case 'content_block_start':
                $this->blocks[$at] = $data['content_block'];
                $this->inputs[$at] = '';
                if (($data['content_block']['type'] ?? '') === 'text') {
                    $this->say('content', $data['content_block']['text'] ?? '');
                }
                break;
            case 'content_block_delta':
                $delta = $data['delta'] ?? [];
                match ($delta['type'] ?? '') {
                    'text_delta' => [$this->blocks[$at]['text'] = ($this->blocks[$at]['text'] ?? '').$delta['text'], $this->say('content', $delta['text'])],
                    'thinking_delta' => [$this->blocks[$at]['thinking'] = ($this->blocks[$at]['thinking'] ?? '').$delta['thinking'], $this->say('reasoning', $delta['thinking'])],
                    'signature_delta' => $this->blocks[$at]['signature'] = ($this->blocks[$at]['signature'] ?? '').$delta['signature'],
                    'input_json_delta' => $this->inputs[$at] .= $delta['partial_json'],
                    default => null,
                };
                break;
            case 'content_block_stop':
                if (($this->blocks[$at]['type'] ?? '') === 'tool_use') {
                    $this->call($this->blocks[$at]['id'], $this->blocks[$at]['name'], $this->inputs[$at] !== '' ? $this->inputs[$at] : (string) json_encode($this->blocks[$at]['input'] ?? []));
                    $this->blocks[$at]['input'] = end($this->calls)['arguments'];
                }
                break;
            case 'message_delta':
                $this->count($data['usage'] ?? []);
                $this->ended = true;
                $why = $data['delta']['stop_reason'] ?? null;
                $this->cut = in_array($why, ['max_tokens', 'model_context_window_exceeded'], true);
                if ($why === 'refusal') {
                    throw new LlmError('The model declined to answer this');
                }
                if ($why !== 'tool_use') {
                    // Only then are the calls whole
                    $this->calls = [];
                }
                break;
            case 'error':
                $kind = $data['error']['type'] ?? '';
                throw new LlmError($data['error']['message'] ?? 'The provider reported an error', 0, in_array($kind, ['overloaded_error', 'api_error', 'rate_limit_error'], true));
        }
    }

    private function count(array $usage): void
    {
        if (isset($usage['input_tokens'])) {
            $this->usage['cached_tokens'] = (int) ($usage['cache_read_input_tokens'] ?? 0);
            $this->usage['cache_creation_tokens'] = (int) ($usage['cache_creation_input_tokens'] ?? 0);
            $this->usage['prompt_tokens'] = (int) $usage['input_tokens'] + $this->usage['cached_tokens'] + $this->usage['cache_creation_tokens'];
        }
        if (isset($usage['output_tokens'])) {
            $this->usage['completion_tokens'] = (int) $usage['output_tokens'];
        }
    }

    protected function raw(): array
    {
        ksort($this->blocks);
        $calls = array_column($this->calls, 'id');

        return array_values(array_filter($this->blocks, fn ($block) => match ($block['type']) {
            'text' => trim($block['text']) !== '',
            'tool_use' => in_array($block['id'], $calls, true),
            default => true,
        }));
    }
}
