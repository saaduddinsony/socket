<?php

namespace Socket\Core;

use Socket\Core\Http\Request;
use Socket\Core\Support\Jwt;
use Socket\Core\Support\Oidc;

/** Works out who a request comes from. */
final class Access
{
    /** What a token of the secret before can be: one of the two keys, or somebody's own */
    public const KINDS = ['anon', 'service', 'user'];

    public function __construct(private Project $project) {}

    /** The claims of a token this project signed, or null */
    public function claims(string $token): ?array
    {
        $claims = Jwt::read($token, $this->project->config['jwt_secret']);
        $signing = $this->project->config['signing'] ?? [];
        if ($claims !== null || $signing === []) {
            return $claims;
        }
        if (isset($signing['other']) && ($claims = Jwt::read($token, $signing['other']['secret'])) !== null) {
            $signing['step'] === 'switched' && $this->note($claims);

            return $claims;
        }
        $pairs = [...isset($signing['pair']) ? [$signing['pair']['jwk']] : [], ...array_column(array_filter($signing['past'] ?? [], fn ($one) => strtotime($one['until']) > time()), 'jwk')];
        $claims = $pairs === [] ? null : Oidc::signed($token, $pairs);

        // Only people get tokens of a pair. A key of the project is signed with the secret.
        return isset($claims['sub']) ? $claims : null;
    }

    /** Writes down, once a minute, that something still comes with the secret that is about to end */
    private function note(array $claims): void
    {
        $kind = isset($claims['sub']) ? 'user' : (($claims['role'] ?? '') === 'service_role' ? 'service' : 'anon');
        $file = $this->project->path("old-{$kind}.seen");
        if (@filemtime($file) < time() - 60) {
            @touch($file);
        }
    }

    /** A token for somebody, signed with the project's key pair where it has one, and with its secret otherwise */
    public function sign(array $claims): string
    {
        $config = $this->project->config;
        $pair = $config['signing']['pair'] ?? null;

        return $pair === null ? Jwt::sign($claims, $config['jwt_secret'], isset($config['signing']['kid']) ? ['kid' => $config['signing']['kid']] : []) : Jwt::signPair($claims, $pair['private'], $pair['jwk']['kid']);
    }

    /** The claims of somebody's token: one that this project signed, or that of another sign-in service it accepts */
    public function anyone(string $token): ?array
    {
        $claims = $this->claims($token);

        return $claims === null ? (new Auth\ThirdParty($this->project))->claims($token) : (Jwt::expired($claims) ? null : $claims);
    }

    /** The role of one of the project's two keys, or null for anything else */
    public function keyRole(string $key): ?string
    {
        if ($key === '') {
            return null;
        }
        if (hash_equals($this->project->config['service_key'], $key)) {
            return 'service_role';
        }
        if (hash_equals($this->project->config['anon_key'], $key)) {
            return 'anon';
        }
        if (preg_match('/^sb_(publishable|secret)_[A-Za-z0-9_-]{20,}$/D', $key)) {
            // One of the keys made in the dashboard. Deleting it there ends it at once.
            $row = (new Data\Own($this->project))->one('socket.api_keys', ['key_hash' => hash('sha256', $key)]);

            return $row === null ? null : ($row['type'] === 'secret' ? 'service_role' : 'anon');
        }
        // A key made earlier with the same secret is still a key. A user's token is not.
        $claims = $this->claims($key);
        if ($claims !== null && ! isset($claims['sub']) && in_array($claims['role'] ?? null, ['anon', 'service_role'], true) && ! Jwt::expired($claims)) {
            return $claims['role'];
        }

        return null;
    }

    public static function bearer(Request $request): string
    {
        $header = $request->header('authorization');

        return preg_match('/^bearer\s+(\S+)$/i', $header, $m) ? $m[1] : '';
    }

    /** A request to the Data API and Storage: a key of the project, and maybe a user's token with it */
    public function caller(Request $request, bool $needsKey = true): Caller
    {
        $token = self::bearer($request);
        $key = $request->header('apikey') ?: ($request->param('apikey') ?? '');
        if ($key === '' && ! $needsKey) {
            $key = $token === '' ? $this->project->config['anon_key'] : $token;
            if ($this->keyRole($key) === null) {
                $key = $this->project->config['anon_key'];
            }
        }
        // Some servers drop one of the two headers. Either of them may bring the key.
        $role = $this->keyRole($key !== '' ? $key : $token);
        if ($role === null) {
            throw new Fail(401, 'invalid_key', $key === '' ? 'No API key found in request' : 'Invalid API key', hint: 'Send one of the project\'s keys in the apikey header.');
        }
        if ($token === '' || $token === $key) {
            return new Caller($role, ['role' => $role], $this->settings($request));
        }

        return $this->user($token, $request);
    }

    public function user(string $token, Request $request): Caller
    {
        $role = $this->keyRole($token);
        if ($role !== null) {
            return new Caller($role, ['role' => $role], $this->settings($request));
        }
        $claims = $this->claims($token);
        if ($claims === null) {
            $others = new Auth\ThirdParty($this->project);
            $claims = $others->claims($token) ?? ($others->hasRunOut($token) ? ['exp' => 1] : null);
        }
        if ($claims === null) {
            throw new Fail(401, 'PGRST301', 'JWSError JWSInvalidSignature', headers: ['www-authenticate' => 'Bearer error="invalid_token"']);
        }
        if (Jwt::expired($claims)) {
            throw new Fail(401, 'PGRST303', 'JWT expired', headers: ['www-authenticate' => 'Bearer error="invalid_token", error_description="JWT expired"']);
        }
        $role = $claims['role'] ?? 'anon';
        if (! in_array($role, Caller::ROLES, true)) {
            throw new Fail(401, 'PGRST302', 'The token names a role this project does not have');
        }

        return new Caller($role, $claims, $this->settings($request));
    }

    private function settings(Request $request): array
    {
        $headers = array_diff_key($request->headers, array_flip(['authorization', 'apikey', 'cookie']));

        return ['request.headers' => Support\Json::encode((object) $headers), 'request.method' => $request->method, 'request.path' => $request->path];
    }

    /** Only the service key */
    public function service(Request $request): Caller
    {
        $caller = $this->caller($request);
        if (! $caller->isService()) {
            throw new Fail(403, 'forbidden', 'This needs the service key');
        }

        return $caller;
    }
}
