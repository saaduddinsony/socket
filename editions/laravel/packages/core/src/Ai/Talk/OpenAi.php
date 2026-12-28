<?php

namespace Socket\Core\Ai\Talk;

use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Models;

/** OpenAI's Responses. Its newest models use tools nowhere else. */
final class OpenAi extends Talk
{
    /** @var array<int,array> */
    private array $items = [];

    public function request(string $key, string $system, array $messages, array $tools, array $options): array
    {
        $input = [];
        foreach ($messages as $message) {
            if ($message['role'] === 'tool') {
                $input[] = ['type' => 'function_call_output', 'call_id' => $message['id'], 'output' => $message['content']];
            } elseif ($message['role'] === 'assistant' && isset($message['raw'])) {
                array_push($input, ...$message['raw']['data']);
            } else {
                trim($message['content']) === '' || $input[] = ['role' => $message['role'], 'content' => ($message['files'] ?? []) === [] ? $message['content'] : [
                    ...array_map(fn ($file) => str_starts_with($file['type'], 'image/') ? ['type' => 'input_image', 'image_url' => self::inline($file), 'detail' => 'high'] : ['type' => 'input_file', 'filename' => $file['name'], 'file_data' => self::inline($file)], $message['files']),
                    ['type' => 'input_text', 'text' => $message['content']],
                ]];
                foreach ($message['calls'] ?? [] as $call) {
                    $input[] = ['type' => 'function_call', 'call_id' => $call['id'], 'name' => $call['name'], 'arguments' => json_encode(self::object($call['arguments']), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)];
                }
            }
        }
        // Nothing is kept at OpenAI. The thoughts come along sealed instead, and go back with the next question.
        $body = ['model' => $this->name, 'stream' => true, 'store' => false, 'input' => $input] + ($system === '' ? [] : ['instructions' => $system]);
        if ($tools !== []) {
            $body['tools'] = array_map(fn ($tool) => ['type' => 'function', 'name' => $tool['name'], 'description' => $tool['description'], 'parameters' => self::schema($tool['input_schema']), 'strict' => false], $tools);
            ($options['quiet'] ?? false) && $body['tool_choice'] = 'none';
        }
        if (Models::thinks($this->name)) {
            $body['include'] = ['reasoning.encrypted_content'];
            $body['reasoning'] = array_filter(['effort' => $options['effort'] ?? null, 'summary' => isset($options['effort']) && ! isset($options['no_summary']) ? 'auto' : null]);
            if ($body['reasoning'] === []) {
                unset($body['reasoning']);
            }
        } elseif (isset($options['temperature'])) {
            $body['temperature'] = $options['temperature'];
        }
        if (isset($options['max_tokens'])) {
            $body['max_output_tokens'] = max(16, $options['max_tokens']);
        }
        $format = $options['response_format'] ?? null;
        if (is_array($format)) {
            $body['text'] = ['format' => $format['type'] === 'json_schema' ? ['type' => 'json_schema'] + ($format['json_schema'] ?? $format) + ['name' => 'answer'] : ['type' => $format['type']]];
        }

        return ['/v1/responses', ['authorization' => "Bearer {$key}"], $body];
    }

    public function event(array $data): void
    {
        switch ($data['type'] ?? '') {
            case 'response.output_text.delta':
            case 'response.refusal.delta':
                $this->say('content', $data['delta'] ?? '');
                break;
            case 'response.reasoning_summary_part.added':
                $this->reasoning === '' || $this->say('reasoning', "\n\n");
                break;
            case 'response.reasoning_summary_text.delta':
                $this->say('reasoning', $data['delta'] ?? '');
                break;
            case 'response.output_item.done':
                $item = $data['item'] ?? [];
                $this->items[(int) ($data['output_index'] ?? count($this->items))] = $item;
                if (($item['type'] ?? '') === 'function_call') {
                    $this->call($item['call_id'], $item['name'], $item['arguments'] ?? '');
                }
                break;
            case 'response.completed':
            case 'response.incomplete':
                $this->ended = true;
                $usage = $data['response']['usage'] ?? [];
                $this->usage = array_filter([
                    'prompt_tokens' => $usage['input_tokens'] ?? null, 'completion_tokens' => $usage['output_tokens'] ?? null, 'total_tokens' => $usage['total_tokens'] ?? null,
                    'reasoning_tokens' => $usage['output_tokens_details']['reasoning_tokens'] ?? null, 'cached_tokens' => $usage['input_tokens_details']['cached_tokens'] ?? null,
                    'cache_creation_tokens' => $usage['input_tokens_details']['cache_write_tokens'] ?? null,
                ], fn ($count) => $count !== null);
                if ($data['type'] === 'response.incomplete') {
                    if (($data['response']['incomplete_details']['reason'] ?? '') === 'content_filter') {
                        throw new LlmError('The model declined to answer this');
                    }
                    $this->cut = true;
                    $this->calls = [];
                }
                break;
            case 'response.failed':
            case 'error':
                $error = $data['response']['error'] ?? $data['error'] ?? $data;
                throw new LlmError($error['message'] ?? 'The provider reported an error', 0, in_array($error['code'] ?? '', ['server_error', 'rate_limit_exceeded'], true));
        }
    }

    protected function raw(): array
    {
        ksort($this->items);
        $calls = array_column($this->calls, 'id');

        return array_values(array_filter($this->items, fn ($item) => ($item['type'] ?? '') !== 'function_call' || in_array($item['call_id'], $calls, true)));
    }
}
