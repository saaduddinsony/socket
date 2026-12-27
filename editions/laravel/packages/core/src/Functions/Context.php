<?php

namespace Socket\Core\Functions;

use Socket\Core\Caller;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Net;

/**
 * What a PHP function gets.
 *
 *     <?php
 *     return function ($socket) {
 *         $name = $socket->json('name') ?? 'world';
 *         return ['message' => "Hello {$name}!"];
 *     };
 */
final class Context
{
    /** @param array<string,string> $environment @param ?array<string,mixed> $claims @param \Closure(string,string):void $logger */
    public function __construct(private Project $project, public readonly Request $request, private array $environment, private ?array $claims, private \Closure $logger) {}

    public function method(): string
    {
        return $this->request->method;
    }

    /** The JSON body, or one field of it */
    public function json(?string $field = null): mixed
    {
        $body = json_decode($this->request->body(), true);

        return $field === null ? $body : ($body[$field] ?? null);
    }

    public function query(string $name): ?string
    {
        return $this->request->param($name);
    }

    public function header(string $name): string
    {
        return $this->request->header(strtolower($name));
    }

    /** A secret, or null */
    public function env(string $name): ?string
    {
        return $this->environment[$name] ?? null;
    }

    /** The claims of the signed-in user who calls, or null */
    public function user(): ?array
    {
        return isset($this->claims['sub']) ? $this->claims : null;
    }

    /**
     * Runs SQL as the owner. Values go in as $1, $2 and so on.
     *
     * @return list<array<string,mixed>>
     */
    public function sql(string $sql, array $values = []): array
    {
        return $this->asCaller(Caller::service(), $sql, $values);
    }

    /** Runs SQL as the user who calls, so that the policies apply */
    public function sqlAsUser(string $sql, array $values = []): array
    {
        $role = in_array($this->claims['role'] ?? '', Caller::ROLES, true) ? $this->claims['role'] : 'anon';

        return $this->asCaller(new Caller($role, $this->claims ?? ['role' => 'anon']), $sql, $values);
    }

    private function asCaller(Caller $caller, string $sql, array $values): array
    {
        return $this->project->engine()->run($caller, \Socket\Core\Engine\Literal::fill($sql, $values))['rows'];
    }

    /** @return array{status:int,headers:array<string,string>,body:string} */
    public function fetch(string $url, array $options = []): array
    {
        $body = $options['body'] ?? null;
        $headers = $options['headers'] ?? [];
        if (is_array($body)) {
            $body = json_encode($body);
            $headers += ['content-type' => 'application/json'];
        }

        return Net::request($options['method'] ?? ($body === null ? 'GET' : 'POST'), $url, $headers, $body, (int) (($options['timeout'] ?? 15) * 1000));
    }

    public function log(mixed $message, string $level = 'info'): void
    {
        ($this->logger)($level, is_string($message) ? $message : (string) json_encode($message));
    }

    public function response(mixed $body, int $status = 200, array $headers = []): Reply
    {
        $headers = array_change_key_case($headers);

        return is_string($body) ? new Reply($status, $body, $headers + ['content-type' => 'text/plain; charset=utf-8']) : Reply::json($body, $status, $headers);
    }
}
