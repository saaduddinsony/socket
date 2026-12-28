<?php

namespace Socket\Core\Ai;

use Socket\Core\Support\Outside;

/** Speaks to an MCP server over HTTP: which tools it has, and calls to them */
final class Mcp
{
    private ?string $session = null;

    private bool $met = false;

    private int $number = 0;

    private string $version = '2025-06-18';

    /** @param array<string,mixed> $headers */
    public function __construct(private string $url, private array $headers, private int $seconds, private string $home) {}

    /** @return list<array{name:string,description:string,input_schema:array}> */
    public function tools(): array
    {
        $tools = [];
        $cursor = null;
        do {
            $page = $this->ask('tools/list', $cursor === null ? [] : ['cursor' => $cursor]);
            foreach (is_array($page->tools ?? null) ? $page->tools : [] as $tool) {
                if (is_string($tool->name ?? null)) {
                    // What is inside a schema stays as it came, because {} and [] are not the same there
                    $tools[] = ['name' => $tool->name, 'description' => is_string($tool->description ?? null) ? $tool->description : '', 'input_schema' => ($tool->inputSchema ?? null) instanceof \stdClass ? get_object_vars($tool->inputSchema) : ['type' => 'object']];
                }
            }
            $cursor = $page->nextCursor ?? null;
        } while (is_string($cursor) && $cursor !== '' && count($tools) < 500);

        return array_slice($tools, 0, 500);
    }

    /** @return array{0:string,1:bool} what it said, and whether it failed */
    public function call(string $name, array $arguments): array
    {
        $result = json_decode((string) json_encode($this->ask('tools/call', ['name' => $name, 'arguments' => $arguments === [] ? new \stdClass : $arguments])), true);
        $parts = [];
        foreach (is_array($result['content'] ?? null) ? $result['content'] : [] as $part) {
            $parts[] = match ($part['type'] ?? '') {
                'text' => (string) ($part['text'] ?? ''),
                'resource' => (string) ($part['resource']['text'] ?? '['.($part['resource']['uri'] ?? 'resource').']'),
                'resource_link' => (string) ($part['uri'] ?? ''),
                default => '['.($part['type'] ?? 'something').' that cannot be shown here]',
            };
        }
        if ($parts === [] && isset($result['structuredContent'])) {
            $parts[] = (string) json_encode($result['structuredContent'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        }

        return [implode("\n", $parts), ($result['isError'] ?? false) === true];
    }

    private function ask(string $method, array $params): \stdClass
    {
        if (! $this->met) {
            $this->met = true;
            $hello = $this->send('initialize', ['protocolVersion' => $this->version, 'capabilities' => new \stdClass, 'clientInfo' => ['name' => 'socket', 'version' => '1']]);
            $this->version = is_string($hello->protocolVersion ?? null) && preg_match('/^[\d-]{10}$/D', $hello->protocolVersion) ? $hello->protocolVersion : $this->version;
            $this->send('notifications/initialized', null);
        }

        return $this->send($method, $params);
    }

    private function send(string $method, ?array $params): \stdClass
    {
        $number = $params === null ? null : ++$this->number;
        $headers = ['content-type' => 'application/json', 'accept' => 'application/json, text/event-stream', 'mcp-protocol-version' => $this->version, 'user-agent' => 'Socket'];
        foreach ($this->headers as $name => $value) {
            is_scalar($value) && $headers[strtolower((string) $name)] = (string) $value;
        }
        $this->session === null || $headers['mcp-session-id'] = $this->session;
        $body = ['jsonrpc' => '2.0', 'method' => $method] + ($number === null ? [] : ['id' => $number, 'params' => $params === [] ? new \stdClass : $params]);
        $answer = Outside::request('POST', $this->url, $headers, (string) json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), 1000 * $this->seconds, 10_000_000, $this->home);
        $this->session ??= $answer['headers']['mcp-session-id'] ?? null;
        if ($number === null) {
            return new \stdClass;
        }
        if ($answer['status'] === 0) {
            throw new \RuntimeException("The MCP server could not be reached: {$answer['error']}");
        }
        foreach ($this->messages($answer) as $message) {
            if (($message->id ?? null) !== $number) {
                continue;
            }
            if (isset($message->error)) {
                throw new \RuntimeException('The MCP server says: '.mb_strcut(is_string($message->error->message ?? null) ? $message->error->message : 'something went wrong', 0, 500));
            }

            return ($message->result ?? null) instanceof \stdClass ? $message->result : new \stdClass;
        }
        throw new \RuntimeException("The MCP server answered with status {$answer['status']}");
    }

    /** @return list<\stdClass> the messages of an answer, which may be one, or a stream of them */
    private function messages(array $answer): array
    {
        if (! str_contains($answer['headers']['content-type'] ?? '', 'text/event-stream')) {
            $one = json_decode($answer['body']);

            return array_values(array_filter(is_array($one) ? $one : [$one], fn ($part) => $part instanceof \stdClass));
        }
        $found = [];
        foreach (preg_split('/\r?\n\r?\n/', $answer['body']) as $event) {
            $data = implode("\n", array_map(fn ($line) => preg_replace('/^data: ?/', '', $line), preg_grep('/^data:/', preg_split('/\r?\n/', $event))));
            ($one = json_decode($data)) instanceof \stdClass && $found[] = $one;
        }

        return $found;
    }
}
