<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Net;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;

/** The project's own keys at the model providers. They are kept sealed, and never shown again. */
final class Keys
{
    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    public function answer(string $method, string $path, array $body): ?Reply
    {
        $text = fn (string $name) => is_string($body[$name] ?? null) ? trim($body[$name]) : '';
        if ($path === '' && $method === 'GET') {
            return Reply::json($this->list());
        }
        if ($path === '/platform_supported' && $method === 'GET') {
            // The hosting company brings no keys of its own
            return Reply::json(['providers' => []]);
        }
        if ($path === '' && $method === 'POST') {
            [$provider, $key] = $this->given($text('provider'), $text('api_key'));
            [$row, $new] = $this->keep($provider, $key);

            return Reply::json($row, $new ? 201 : 200);
        }
        if ($path === '/validate' && $method === 'POST') {
            [$provider, $key] = $this->given($text('provider'), $text('api_key'));
            [$ok, , $error] = $this->check($provider, $key);

            return Reply::json(['is_valid' => $ok] + ($error === null ? [] : ['error' => $error]));
        }
        if ($path === '' && $method === 'PUT') {
            return $this->many($body);
        }
        if ($method === 'DELETE' && preg_match('#^/([a-z]+)$#D', strtolower($path), $m)) {
            if (! in_array($m[1], Models::PROVIDERS, true)) {
                throw new Fail(400, 'unknown_provider', "Unknown provider: {$m[1]}");
            }
            $this->own->delete('ai.ai_provider_keys', ['provider' => $m[1]]);

            return Reply::none();
        }

        return null;
    }

    /** @return array{0:string,1:string} */
    private function given(string $provider, string $key): array
    {
        $provider = strtolower($provider);
        if ($provider === '' || $key === '') {
            throw new Fail(400, 'missing', 'provider and api_key are required');
        }
        if (! in_array($provider, Models::PROVIDERS, true)) {
            throw new Fail(400, 'unknown_provider', "Unknown provider: {$provider}. Allowed: ".implode(', ', Models::PROVIDERS));
        }
        if (strlen($key) > 1000 || preg_match('/[^\x21-\x7e]/', $key)) {
            throw new Fail(400, 'bad_key', 'This is not an API key');
        }

        return [$provider, $key];
    }

    /** All of them, or none */
    private function many(array $body): Reply
    {
        $unknown = array_diff(array_keys($body), Models::PROVIDERS);
        if ($unknown !== []) {
            throw new Fail(400, 'unknown_provider', 'Unknown providers: '.implode(', ', $unknown));
        }
        $given = [];
        foreach (array_filter($body, fn ($key) => is_string($key) && trim($key) !== '') as $provider => $key) {
            $given[$provider] = $this->given($provider, trim($key))[1];
        }
        if ($given === []) {
            return Reply::json($this->list());
        }
        $checks = [];
        foreach ($given as $provider => $key) {
            $checks[$provider] = $this->check($provider, $key);
            $this->refuse($provider, $checks[$provider]);
        }

        return Reply::json($this->project->db->transaction(fn () => array_map(fn ($provider) => $this->keep($provider, $given[$provider], $checks[$provider])[0], array_keys($given))));
    }

    private function refuse(string $provider, array $check): void
    {
        [$ok, $status, $error] = $check;
        if (! $ok && in_array($status, [401, 403], true)) {
            throw new Refused(400, ['error' => 'Validation failed', 'message' => "Validation failed: {$provider}: {$error}", 'fields' => [$provider => $error]]);
        }
    }

    /** @return array{0:array,1:bool} */
    private function keep(string $provider, string $key, ?array $check = null): array
    {
        $check ??= $this->check($provider, $key);
        $this->refuse($provider, $check);
        $set = ['api_key_encrypted' => Seal::close($this->project, "ai {$provider}", $key), 'is_valid' => $check[0], 'last_validated_at' => $check[0] ? Time::now() : null, 'updated_at' => Time::now()];
        $new = $this->own->one('ai.ai_provider_keys', ['provider' => $provider]) === null;
        $new ? $this->own->insert('ai.ai_provider_keys', ['provider' => $provider] + $set) : $this->own->update('ai.ai_provider_keys', ['provider' => $provider], $set);

        return [$this->shown($this->own->one('ai.ai_provider_keys', ['provider' => $provider])), $new];
    }

    /** @return array{0:bool,1:int,2:?string} whether the provider takes the key, what it answered, and what is wrong */
    private function check(string $provider, string $key): array
    {
        [$path, $headers] = match ($provider) {
            'anthropic' => ['/v1/models', ['x-api-key' => $key, 'anthropic-version' => Llm::CLAUDE_VERSION]],
            'google' => ['/v1beta/models', ['x-goog-api-key' => $key]],
            'openrouter' => ['/api/v1/auth/key', ['authorization' => "Bearer {$key}"]],
            default => ['/v1/models', ['authorization' => "Bearer {$key}"]],
        };
        $answer = Net::request('GET', Llm::base($provider).$path, $headers);
        if ($answer['status'] === 200) {
            return [true, 200, null];
        }

        return [false, $answer['status'], $answer['status'] === 0 ? 'The provider could not be reached' : "Provider returned {$answer['status']}"];
    }

    private function list(): array
    {
        return array_map(fn ($row) => $this->shown($row), $this->own->all('ai.ai_provider_keys', [], 'provider'));
    }

    private function shown(array $row): array
    {
        $key = Seal::open($this->project, "ai {$row['provider']}", $row['api_key_encrypted']);

        return [
            'id' => $row['id'], 'provider' => $row['provider'],
            'masked_key' => $key === null || strlen($key) < 16 ? '***' : substr($key, 0, 3).'...'.substr($key, -4),
            'is_valid' => $key !== null && (bool) $row['is_valid'], 'last_validated_at' => Time::json($row['last_validated_at']),
            'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at']),
        ];
    }

    /** The key to call a model with. @param array<string,string> $run keys that came with a run, in place of the project's */
    public function for(string $model, array $run = []): string
    {
        [$provider] = Models::of($model);
        if (isset($run[$provider])) {
            return $run[$provider];
        }
        $row = $this->own->one('ai.ai_provider_keys', ['provider' => $provider]);
        if ($row === null) {
            throw new Fail(400, 'no_provider_key', "Model {$model} needs an API key for {$provider}. Add one in Settings → LLM Provider Keys.");
        }

        return Seal::open($this->project, "ai {$provider}", $row['api_key_encrypted']) ?? throw new Fail(400, 'provider_key_decrypt_failed', "The saved key for {$provider} can no longer be opened, because the project's secret changed. Enter it again in Settings → LLM Provider Keys.");
    }
}
