<?php

namespace Socket\Core\Auth;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Jwt;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * The project as a sign-in provider for other apps (OAuth 2.1 and OpenID Connect): "Sign in with ...".
 *
 * An app sends its visitor to /oauth/authorize. From there they go to a page of the project's own site, which shows
 * who asks for what and sends back a yes or a no. With a yes the app gets a code, and for the code its tokens.
 */
final class OAuthServer
{
    public const SCOPES = ['openid', 'profile', 'email', 'phone', 'offline_access'];

    private const METHODS = ['none', 'client_secret_basic', 'client_secret_post'];

    /** Seconds in which somebody can answer, and the app can use the code */
    private const TIME = 600;

    private Own $own;

    public function __construct(private Project $project, private Settings $settings, private Users $users, private Sessions $sessions)
    {
        $this->own = new Own($project);
    }

    public function mustBeOn(): void
    {
        if (! $this->settings->on('OAUTH_SERVER_ENABLED')) {
            throw new Fail(404, 'feature_disabled', 'OAuth server is disabled');
        }
    }

    private function notTooOften(string $kind, string $ip, int $most): void
    {
        $limits = new Limits($this->project);
        $limits->check($kind, $ip, $most);
        $limits->hit($kind, $ip, 300);
    }

    // ------------------------------------------------------------------ what it can do

    public function discovery(): Reply
    {
        $at = $this->settings->issuer();

        return Reply::json([
            'issuer' => $at, 'authorization_endpoint' => "{$at}/oauth/authorize", 'token_endpoint' => "{$at}/oauth/token", 'jwks_uri' => "{$at}/.well-known/jwks.json", 'userinfo_endpoint' => "{$at}/oauth/userinfo",
        ] + ($this->settings->on('OAUTH_SERVER_ENABLED') && $this->settings->on('OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION') ? ['registration_endpoint' => "{$at}/oauth/clients/register"] : []) + [
            'scopes_supported' => self::SCOPES, 'response_types_supported' => ['code'], 'response_modes_supported' => ['query'], 'grant_types_supported' => ['authorization_code', 'refresh_token'], 'subject_types_supported' => ['public'],
            'id_token_signing_alg_values_supported' => ['RS256'], 'token_endpoint_auth_methods_supported' => ['client_secret_basic', 'client_secret_post', 'none'], 'code_challenge_methods_supported' => ['S256', 'plain'],
            'claims_supported' => ['sub', 'aud', 'iss', 'exp', 'iat', 'auth_time', 'nonce', 'email', 'email_verified', 'phone_number', 'phone_number_verified', 'name', 'picture', 'preferred_username', 'updated_at'],
        ], 200, ['cache-control' => 'public, max-age=600']);
    }

    /**
     * The key that apps check ID tokens with, and those of the pair that the project signs sign-in tokens with. Without a pair these
     * are signed with the project's secret, which is not for others.
     */
    public function keys(): Reply
    {
        $signing = $this->project->config['signing'] ?? [];
        $keys = [...isset($signing['pair']) ? [$signing['pair']['jwk']] : [], ...array_column(array_filter($signing['past'] ?? [], fn ($one) => strtotime($one['until']) > time()), 'jwk')];
        if ($this->settings->on('OAUTH_SERVER_ENABLED') && ($key = $this->key(false)) !== null) {
            $rsa = openssl_pkey_get_details($key)['rsa'];
            $keys[] = ['kty' => 'RSA', 'use' => 'sig', 'alg' => 'RS256', 'kid' => self::name($rsa), 'n' => Jwt::pack($rsa['n']), 'e' => Jwt::pack($rsa['e'])];
        }

        return Reply::json(['keys' => $keys], 200, ['cache-control' => 'public, max-age=600']);
    }

    /** The name that RFC 7638 gives a key */
    private static function name(array $rsa): string
    {
        return Jwt::pack(hash('sha256', Json::encode(['e' => Jwt::pack($rsa['e']), 'kty' => 'RSA', 'n' => Jwt::pack($rsa['n'])]), true));
    }

    /** @return array{OAUTH_SERVER_PRIVATE_KEY:string} */
    public static function newKey(): array
    {
        $key = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
        if ($key === false || ! openssl_pkey_export($key, $private)) {
            throw new Fail(500, 'unexpected_failure', 'This server could not make a key for ID tokens: '.(openssl_error_string() ?: 'openssl gives no reason'));
        }

        return ['OAUTH_SERVER_PRIVATE_KEY' => $private];
    }

    private function key(bool $make): ?\OpenSSLAsymmetricKey
    {
        $text = (string) $this->settings->get('OAUTH_SERVER_PRIVATE_KEY');
        if ($text === '' && $make && $this->project->host !== null) {
            // A project that came back from a backup has the switch and not the key
            $this->project->host->refresh($this->project);
            $text = (string) $this->settings->get('OAUTH_SERVER_PRIVATE_KEY');
            if ($text === '') {
                $settings = $this->project->settings;
                $settings['auth'] = self::newKey() + ($settings['auth'] ?? []);
                $this->project->host->saveSettings($this->project, $settings);
                $text = $settings['auth']['OAUTH_SERVER_PRIVATE_KEY'];
            }
        }

        return $text === '' ? null : (openssl_pkey_get_private($text) ?: null);
    }

    // ------------------------------------------------------------------ the apps

    private static function wrong(string $why): Fail
    {
        return new Fail(400, 'validation_failed', $why);
    }

    /** @return ?string what is wrong with an address that a browser is to be sent back to */
    private static function badAddress(mixed $url): ?string
    {
        if (! is_string($url) || $url === '') {
            return 'redirect URI cannot be empty';
        }
        $parts = preg_match('/[\x00-\x20\\\\<>"]/', $url) || strlen($url) > 2048 ? false : parse_url($url);
        if ($parts === false) {
            return 'invalid URL format';
        }
        $scheme = strtolower($parts['scheme'] ?? '');
        if ($scheme === '' || ($parts['host'] ?? '') === '') {
            return 'must have scheme and host';
        }
        if (in_array($scheme, ['javascript', 'data', 'file', 'vbscript', 'about', 'blob'], true)) {
            return "scheme '{$scheme}' is not allowed for security reasons";
        }
        if ($scheme === 'http' && ! in_array(strtolower($parts['host']), ['localhost', '127.0.0.1', '[::1]'], true)) {
            return 'HTTP scheme only allowed for localhost';
        }

        return str_contains($url, '#') ? 'fragment not allowed in redirect URI' : null;
    }

    /** @return array<string,mixed> the columns that a request sets */
    private function fields(array $body, bool $new): array
    {
        $set = [];
        if ($new || isset($body['redirect_uris'])) {
            $list = $body['redirect_uris'] ?? null;
            if (! is_array($list) || $list === []) {
                throw self::wrong($new ? 'redirect_uris is required' : 'redirect_uris cannot be empty');
            }
            if (count($list) > 10) {
                throw self::wrong('redirect_uris cannot exceed 10 items');
            }
            foreach ($list as $url) {
                if (($why = self::badAddress($url)) !== null) {
                    throw self::wrong("invalid redirect_uri '".(is_string($url) ? mb_substr($url, 0, 200) : '')."': {$why}");
                }
            }
            $set['redirect_uris'] = Json::encode(array_values($list));
        }
        $grants = $body['grant_types'] ?? null;
        if (is_array($grants) && ($grants !== [] || ! $new)) {
            if ($grants === []) {
                throw self::wrong('grant_types cannot be empty');
            }
            foreach ($grants as $grant) {
                if (! in_array($grant, ['authorization_code', 'refresh_token'], true)) {
                    throw self::wrong("grant_types must only contain 'authorization_code' and/or 'refresh_token'");
                }
            }
            $set['grant_types'] = Json::encode(array_values(array_unique($grants)));
        } elseif ($new) {
            $set['grant_types'] = '["authorization_code","refresh_token"]';
        }
        foreach (['client_name' => 1024, 'client_uri' => 2048, 'logo_uri' => 2048] as $name => $most) {
            $value = $body[$name] ?? null;
            if ($value === null) {
                continue;
            }
            if (! is_string($value)) {
                throw self::wrong("{$name} must be a string");
            }
            if (strlen($value) > $most) {
                throw self::wrong("{$name} cannot exceed {$most} characters");
            }
            // Both end up in a page: one as a link, one as a picture
            if ($name !== 'client_name' && $value !== '' && (! preg_match('#^https?://[^\s<>"\\\\]+$#Di', $value) || parse_url($value) === false)) {
                throw self::wrong("{$name} must be a valid URL");
            }
            $set[$name] = $value;
        }

        return $set;
    }

    private static function typeOf(string $method): string
    {
        return $method === 'none' ? 'public' : 'confidential';
    }

    public function register(array $body, string $how): Reply
    {
        $set = $this->fields($body, true);
        [$type, $method] = [$body['client_type'] ?? '', $body['token_endpoint_auth_method'] ?? ''];
        if (! in_array($type, ['', 'public', 'confidential'], true)) {
            throw self::wrong("client_type must be 'public' or 'confidential'");
        }
        if ($method !== '' && ! in_array($method, self::METHODS, true)) {
            throw self::wrong('token_endpoint_auth_method must be one of: ['.implode(' ', self::METHODS).']');
        }
        if ($type !== '' && $method !== '' && $type !== self::typeOf($method)) {
            throw self::wrong("client_type '{$type}' is inconsistent with token_endpoint_auth_method '{$method}' (expected client_type '".self::typeOf($method)."')");
        }
        $type = $type ?: ($method === '' ? 'confidential' : self::typeOf($method));
        $secret = $type === 'public' ? null : self::secret();
        $row = $set + [
            'id' => Uuid::v4(), 'registration_type' => $how, 'client_type' => $type, 'token_endpoint_auth_method' => $method ?: ($type === 'public' ? 'none' : 'client_secret_basic'),
            'client_name' => null, 'client_uri' => null, 'logo_uri' => null, 'client_secret_hash' => $secret === null ? null : hash('sha256', $secret), 'created_at' => Time::now(), 'updated_at' => Time::now(),
        ];
        $this->own->insert('auth.oauth_clients', $row);

        return Reply::json($this->show($row, $secret), 201, ['cache-control' => 'no-store']);
    }

    private static function secret(): string
    {
        return Jwt::pack(random_bytes(32));
    }

    private function show(array $row, ?string $secret = null): array
    {
        return array_filter([
            'client_id' => $row['id'], 'client_secret' => $secret, 'client_type' => $row['client_type'], 'redirect_uris' => Json::arrays($row['redirect_uris']), 'token_endpoint_auth_method' => $row['token_endpoint_auth_method'],
            'grant_types' => Json::arrays($row['grant_types']), 'response_types' => ['code'], 'client_name' => $row['client_name'], 'client_uri' => $row['client_uri'], 'logo_uri' => $row['logo_uri'],
            'registration_type' => $row['registration_type'], 'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at']),
        ], fn ($value) => $value !== null && $value !== '');
    }

    private function client(mixed $id): ?array
    {
        $id = is_string($id) ? Uuid::normal($id) : null;

        return $id === null ? null : $this->own->one('auth.oauth_clients', ['id' => $id, 'deleted_at' => null]);
    }

    /** The owner's list of apps: /admin/oauth/clients */
    public function admin(string $method, ?string $id, bool $renew, array $body): Reply
    {
        $this->mustBeOn();
        if ($id === null) {
            return match ($method) {
                'GET' => Reply::json(['clients' => array_map(fn ($row) => $this->show($row), $this->own->all('auth.oauth_clients', ['deleted_at' => null], 'created_at desc, id'))]),
                'POST' => $this->register($body, 'manual'),
                default => throw new Fail(405, 'not_found', 'Method not allowed'),
            };
        }
        if (Uuid::normal($id) === null) {
            throw self::wrong('invalid client_id format');
        }
        $client = $this->client($id) ?? throw new Fail(404, 'oauth_client_not_found', 'OAuth client not found');
        if ($renew) {
            if ($method !== 'POST') {
                throw new Fail(405, 'not_found', 'Method not allowed');
            }
            if ($client['client_type'] === 'public') {
                throw self::wrong('Cannot regenerate secret for public client');
            }
            $secret = self::secret();
            $this->own->update('auth.oauth_clients', ['id' => $client['id']], ['client_secret_hash' => hash('sha256', $secret), 'updated_at' => Time::now()]);

            return Reply::json($this->show($this->client($client['id']), $secret), 200, ['cache-control' => 'no-store']);
        }
        if ($method === 'GET') {
            return Reply::json($this->show($client));
        }
        if ($method === 'DELETE') {
            $this->project->db->transaction(function () use ($client) {
                $this->own->update('auth.oauth_clients', ['id' => $client['id']], ['deleted_at' => Time::now(), 'client_secret_hash' => null]);
                // Its tokens end with it
                $this->own->delete('auth.sessions', ['oauth_client_id' => $client['id']]);
                $this->own->delete('auth.oauth_authorizations', ['client_id' => $client['id']]);
                $this->own->delete('auth.oauth_consents', ['client_id' => $client['id']]);
            });

            return Reply::none(204);
        }
        if ($method !== 'PUT') {
            throw new Fail(405, 'not_found', 'Method not allowed');
        }
        $set = $this->fields($body, false);
        $how = $body['token_endpoint_auth_method'] ?? null;
        if ($how !== null) {
            if (! in_array($how, self::METHODS, true)) {
                throw self::wrong('invalid token_endpoint_auth_method: must be one of ['.implode(' ', self::METHODS).']');
            }
            if (self::typeOf($how) !== $client['client_type']) {
                throw self::wrong("token_endpoint_auth_method '{$how}' is not valid for client_type '{$client['client_type']}'");
            }
            $set['token_endpoint_auth_method'] = $how;
        }
        if ($set === []) {
            throw self::wrong('No fields provided for update');
        }
        $this->own->update('auth.oauth_clients', ['id' => $client['id']], $set + ['updated_at' => Time::now()]);

        return Reply::json($this->show($this->client($client['id'])));
    }

    public function registerItself(string $ip, array $body): Reply
    {
        $this->mustBeOn();
        if (! $this->settings->on('OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION')) {
            throw new Fail(403, 'oauth_dynamic_client_registration_disabled', 'Dynamic client registration is not enabled');
        }
        $this->notTooOften('oauth-register', $ip, 10);

        return $this->register($body, 'dynamic');
    }

    // ------------------------------------------------------------------ the question to the user

    /** A browser that an app sent */
    public function authorize(Request $request): Reply
    {
        $this->mustBeOn();
        $this->notTooOften('oauth-authorize', $request->ip, 150);
        $get = fn (string $name) => (string) $request->param($name);
        foreach (['client_id', 'redirect_uri'] as $name) {
            if ($get($name) === '') {
                throw self::wrong("{$name} is required");
            }
        }
        $client = $this->client($get('client_id')) ?? throw new Fail(400, 'oauth_client_not_found', 'invalid client_id');
        $to = $get('redirect_uri');
        if (! in_array($to, Json::arrays($client['redirect_uris']), true)) {
            // Nobody is sent to an address that the app has not named before
            throw self::wrong('invalid redirect_uri');
        }
        $state = $get('state');
        $scope = implode(' ', array_values(array_unique(preg_split('/\s+/', $get('scope') === '' ? 'email' : $get('scope'), -1, PREG_SPLIT_NO_EMPTY))));
        $why = $this->problem($get, $scope);
        if ($why !== null) {
            return Reply::redirect(self::back($to, ['error' => 'invalid_request', 'error_description' => $why, 'state' => strlen($state) > 4096 ? '' : $state]), 302);
        }
        $page = trim((string) $this->settings->get('OAUTH_SERVER_AUTHORIZATION_PATH'));
        if ($page === '') {
            return Reply::redirect(self::back($to, ['error' => 'server_error', 'error_description' => 'oauth authorization path not configured', 'state' => $state]), 302);
        }
        $this->project->db->exec($this->project->sql('delete from {auth.oauth_authorizations} where expires_at < ?'), [Time::in(-3600)]);
        $id = Sessions::random();
        $this->own->insert('auth.oauth_authorizations', [
            'id' => Uuid::v4(), 'authorization_id' => $id, 'client_id' => $client['id'], 'redirect_uri' => $to, 'scope' => $scope, 'state' => $state === '' ? null : $state, 'resource' => $get('resource') ?: null,
            'code_challenge' => $get('code_challenge'), 'code_challenge_method' => strtolower($get('code_challenge_method')), 'nonce' => $get('nonce') ?: null, 'status' => 'pending', 'expires_at' => Time::in(self::TIME),
        ]);

        return Reply::redirect($this->settings->siteUrl().'/'.ltrim($page, '/').(str_contains($page, '?') ? '&' : '?')."authorization_id={$id}", 302);
    }

    /** @param \Closure(string):string $get */
    private function problem(\Closure $get, string $scope): ?string
    {
        if (! in_array($get('response_type'), ['', 'code'], true)) {
            return 'only response_type=code is supported';
        }
        if ($scope === '') {
            return 'scope parameter cannot be empty';
        }
        foreach (explode(' ', $scope) as $one) {
            if (! in_array($one, self::SCOPES, true)) {
                return 'unsupported scope: '.mb_substr($one, 0, 100);
            }
        }
        $resource = $get('resource');
        if ($resource !== '' && (strlen($resource) > 2048 || ! preg_match('#^[a-z][a-z0-9+.-]*:[^\s\#?]+$#Di', $resource))) {
            return 'resource must be an absolute URI without a query and a fragment';
        }
        if ($get('code_challenge') === '' || $get('code_challenge_method') === '') {
            return 'PKCE flow requires both code_challenge and code_challenge_method';
        }
        if (! in_array(strtolower($get('code_challenge_method')), ['s256', 'plain'], true)) {
            return "code_challenge_method must be 'S256' or 'plain'";
        }
        if (strlen($get('code_challenge')) < 43 || strlen($get('code_challenge')) > 128) {
            return 'code_challenge must be between 43 and 128 characters';
        }

        return strlen($get('state')) > 4096 ? 'state must be at most 4096 characters' : (strlen($get('nonce')) > 1024 ? 'nonce must be at most 1024 characters' : null);
    }

    /** @param array<string,string> $add */
    private static function back(string $to, array $add): string
    {
        $add = http_build_query(array_filter($add, fn ($value) => $value !== ''), '', '&', PHP_QUERY_RFC3986);

        return $to.(str_contains($to, '?') ? (in_array(substr($to, -1), ['?', '&'], true) ? '' : '&') : '?').$add;
    }

    /** A page of somebody else's must not answer for a visitor who is signed in here */
    private function mustBeHome(Request $request): void
    {
        $origin = $request->header('origin');
        if ($origin !== '' && ! $this->settings->isAllowed($origin) && ! $this->settings->isAllowed("{$origin}/")) {
            throw self::wrong('unauthorized request origin');
        }
    }

    /** @return array the question, locked until the transaction ends */
    private function question(string $id): array
    {
        $missing = new Fail(404, 'oauth_authorization_not_found', 'authorization not found');
        $row = $id === '' ? null : $this->project->db->one($this->project->sql('select * from {auth.oauth_authorizations} where authorization_id = ? for update'), [$id]);
        if ($row === null || Time::unix($row['expires_at']) < time()) {
            throw $missing;
        }

        return $row;
    }

    /** What the project's page shows, or where to go when the user said yes to the same before */
    public function details(Request $request, string $id, array $user): Reply
    {
        $this->mustBeOn();
        $this->mustBeHome($request);
        [$row, $code] = $this->project->db->transaction(function () use ($id, $user) {
            $row = $this->question($id);
            if ($row['status'] !== 'pending') {
                throw self::wrong('authorization request cannot be processed');
            }
            if ($row['user_id'] !== null) {
                return $row['user_id'] === $user['id'] ? [$row, null] : throw new Fail(404, 'oauth_authorization_not_found', 'authorization not found');
            }
            $this->own->update('auth.oauth_authorizations', ['id' => $row['id']], ['user_id' => $user['id']]);
            $consent = $this->own->one('auth.oauth_consents', ['user_id' => $user['id'], 'client_id' => $row['client_id'], 'revoked_at' => null]);
            $known = $consent !== null && array_diff(explode(' ', $row['scope']), explode(' ', $consent['scopes'])) === [];

            return [$row, $known ? $this->approve($row) : null];
        });
        if ($code !== null) {
            return Reply::json(['redirect_url' => self::back($row['redirect_uri'], ['code' => $code, 'state' => (string) $row['state']])], 200, ['cache-control' => 'no-store']);
        }
        $client = $this->client($row['client_id']) ?? throw new Fail(404, 'oauth_authorization_not_found', 'authorization not found');

        return Reply::json([
            'authorization_id' => $row['authorization_id'], 'redirect_uri' => $row['redirect_uri'], 'client' => self::card($client),
            'user' => array_filter(['id' => $user['id'], 'email' => $user['email']]), 'scope' => $row['scope'],
        ], 200, ['cache-control' => 'no-store']);
    }

    private static function card(array $client): array
    {
        return array_filter(['id' => $client['id'], 'name' => $client['client_name'], 'uri' => $client['client_uri'], 'logo_uri' => $client['logo_uri']], fn ($value) => $value !== null && $value !== '');
    }

    /** @return string the code for the app. Only its hash is kept. */
    private function approve(array $row): string
    {
        $code = Sessions::random(40);
        $this->own->update('auth.oauth_authorizations', ['id' => $row['id']], ['status' => 'approved', 'authorization_code' => hash('sha256', $code), 'approved_at' => Time::now()]);

        return $code;
    }

    public function decide(Request $request, string $id, array $user, array $body): Reply
    {
        $this->mustBeOn();
        $this->mustBeHome($request);
        $action = $body['action'] ?? null;
        if (! in_array($action, ['approve', 'deny'], true)) {
            throw self::wrong("action must be 'approve' or 'deny'");
        }
        $to = $this->project->db->transaction(function () use ($id, $user, $action) {
            $row = $this->question($id);
            if ($row['status'] !== 'pending') {
                throw self::wrong('authorization request is no longer pending');
            }
            if ($row['user_id'] !== $user['id']) {
                throw new Fail(404, 'oauth_authorization_not_found', 'authorization not found');
            }
            if ($action === 'deny') {
                $this->own->update('auth.oauth_authorizations', ['id' => $row['id']], ['status' => 'denied']);

                return self::back($row['redirect_uri'], ['error' => 'access_denied', 'error_description' => 'User denied the request', 'state' => (string) $row['state']]);
            }
            $consent = ['scopes' => $row['scope'], 'granted_at' => Time::now(), 'revoked_at' => null];
            $match = ['user_id' => $user['id'], 'client_id' => $row['client_id']];
            if ($this->own->one('auth.oauth_consents', $match) === null) {
                $this->own->insert('auth.oauth_consents', ['id' => Uuid::v4()] + $match + $consent);
            } else {
                $this->own->update('auth.oauth_consents', $match, $consent);
            }

            return self::back($row['redirect_uri'], ['code' => $this->approve($row), 'state' => (string) $row['state']]);
        });

        return Reply::json(['redirect_url' => $to], 200, ['cache-control' => 'no-store']);
    }

    // ------------------------------------------------------------------ what a user has allowed

    public function grants(string $method, Request $request, array $user): Reply
    {
        $this->mustBeOn();
        if ($method === 'GET') {
            $list = [];
            foreach ($this->own->all('auth.oauth_consents', ['user_id' => $user['id'], 'revoked_at' => null], 'granted_at desc, id') as $consent) {
                if (($client = $this->client($consent['client_id'])) !== null) {
                    $list[] = ['client' => self::card($client), 'scopes' => explode(' ', $consent['scopes']), 'granted_at' => Time::json($consent['granted_at'])];
                }
            }

            return Reply::json($list);
        }
        $id = (string) $request->param('client_id');
        if ($id === '' || Uuid::normal($id) === null) {
            throw self::wrong($id === '' ? 'client_id query parameter is required' : 'invalid client_id format');
        }
        $this->project->db->transaction(function () use ($user, $id) {
            $match = ['user_id' => $user['id'], 'client_id' => Uuid::normal($id)];
            if ($this->own->update('auth.oauth_consents', $match + ['revoked_at' => null], ['revoked_at' => Time::now()]) === 0) {
                throw new Fail(404, 'oauth_consent_not_found', 'No active grant found for this client');
            }
            $this->own->delete('auth.sessions', ['user_id' => $user['id'], 'oauth_client_id' => $match['client_id']]);
            $this->own->delete('auth.oauth_authorizations', $match);
        });
        $this->users->audit('token_revoked', $user, $request->ip, ['oauth_client_id' => $id]);

        return Reply::none(204);
    }

    // ------------------------------------------------------------------ tokens

    private static function refuse(string $error, string $why, int $status = 400): OAuthFail
    {
        return new OAuthFail($status, $error, $why);
    }

    /** An app asks for its tokens. @param array<string,mixed> $body */
    public function token(Request $request, array $body): Reply
    {
        $this->mustBeOn();
        $get = fn (string $name) => is_string($body[$name] ?? null) ? $body[$name] : '';
        $client = $this->signedIn($request, $get);
        $grant = $get('grant_type');
        if ($grant === '') {
            throw self::refuse('invalid_request', 'grant_type is required');
        }
        if (! in_array($grant, Json::arrays($client['grant_types']), true)) {
            throw self::refuse('unsupported_grant_type', "Client is not allowed to use grant type: {$grant}");
        }
        if ($grant === 'authorization_code') {
            $answer = $this->exchange($request, $client, $get);
        } elseif ($get('refresh_token') === '') {
            throw self::refuse('invalid_request', 'refresh_token is required for refresh_token grant');
        } else {
            try {
                $answer = $this->sessions->refresh($get('refresh_token'), $client['id']);
            } catch (OAuthFail $fail) {
                throw $fail;
            } catch (Fail $fail) {
                // The word on which an app sends its visitor to sign in again
                throw self::refuse('invalid_grant', $fail->getMessage());
            }
        }

        return Reply::json(array_intersect_key($answer, array_flip(['access_token', 'token_type', 'expires_in', 'refresh_token', 'scope', 'id_token'])), 200, ['cache-control' => 'no-store', 'pragma' => 'no-cache']);
    }

    /** @param \Closure(string):string $get */
    private function signedIn(Request $request, \Closure $get): array
    {
        $bad = fn (string $why) => self::refuse('invalid_client', $why, 401);
        [$id, $secret] = [$get('client_id'), $get('client_secret')];
        $method = $secret === '' ? 'none' : 'client_secret_post';
        if (preg_match('/^Basic\s+(.+)$/i', $request->header('authorization'), $m)) {
            $pair = explode(':', (string) base64_decode(trim($m[1])), 2);
            if (count($pair) !== 2) {
                throw $bad('invalid basic auth format');
            }
            [$id, $secret, $method] = [urldecode($pair[0]), urldecode($pair[1]), 'client_secret_basic'];
        }
        if ($id === '') {
            throw $bad('client_id is required');
        }
        $limits = new Limits($this->project);
        $limits->check('oauth-client', $id.' '.$request->ip, 30);
        $client = $this->client($id);
        if ($client === null || $method !== $client['token_endpoint_auth_method'] || ($method !== 'none' && ! hash_equals((string) $client['client_secret_hash'], hash('sha256', $secret)))) {
            $limits->hit('oauth-client', $id.' '.$request->ip, 300);
            throw $bad($client !== null && $method !== $client['token_endpoint_auth_method'] ? "invalid authentication method: client is registered for '{$client['token_endpoint_auth_method']}' but '{$method}' was used" : 'Invalid client credentials');
        }

        return $client;
    }

    /** @param \Closure(string):string $get */
    private function exchange(Request $request, array $client, \Closure $get): array
    {
        $bad = fn (string $why) => self::refuse('invalid_grant', $why);
        if ($get('code') === '') {
            throw self::refuse('invalid_request', 'code is required for authorization_code grant');
        }

        return $this->project->db->transaction(function () use ($request, $client, $get, $bad) {
            $row = $this->project->db->one($this->project->sql('select * from {auth.oauth_authorizations} where authorization_code = ? for update'), [hash('sha256', $get('code'))]);
            if ($row === null || $row['status'] !== 'approved') {
                throw $bad('Invalid authorization code');
            }
            if ($row['client_id'] !== $client['id']) {
                throw $bad('Authorization code was not issued for this client');
            }
            if (Time::unix($row['expires_at']) < time()) {
                throw $bad('Authorization code has expired');
            }
            if ($get('resource') !== '' && $get('resource') !== (string) $row['resource']) {
                throw $bad('Authorization code resource does not match the resource parameter');
            }
            if ($get('redirect_uri') !== '' && $get('redirect_uri') !== $row['redirect_uri']) {
                throw $bad('Invalid redirect_uri');
            }
            $proof = $get('code_verifier');
            if ($proof === '' || ! hash_equals($row['code_challenge'], $row['code_challenge_method'] === 's256' ? Jwt::pack(hash('sha256', $proof, true)) : $proof)) {
                throw $bad('PKCE verification failed: '.($proof === '' ? 'code_verifier is required when PKCE challenge is present' : 'code challenge does not match previously saved code verifier'));
            }
            $user = $this->users->find((string) $row['user_id']) ?? throw $bad('User not found for authorization code');
            if (Users::isBanned($user)) {
                throw self::refuse('access_denied', 'User is banned');
            }
            // A code works once
            $this->own->delete('auth.oauth_authorizations', ['id' => $row['id']]);
            $was = $user['last_sign_in_at'];
            $answer = $this->sessions->start($user, 'oauth_provider/authorization_code', $request->ip, $request->header('user-agent'), client: $client['id'], scopes: $row['scope']);
            $this->users->audit('login', $user, $request->ip, ['provider_type' => 'oauth_provider_authorization_code', 'client_id' => $client['id']]);
            $scopes = explode(' ', $row['scope']);
            if (in_array('openid', $scopes, true)) {
                $answer['id_token'] = $this->idToken($user, $client['id'], $scopes, $row['nonce'], $was === null ? time() : Time::unix($was));
            }

            return $answer + ['scope' => $row['scope']];
        });
    }

    /** @param list<string> $scopes */
    private function idToken(array $user, string $client, array $scopes, ?string $nonce, int $signedIn): string
    {
        $key = $this->key(true) ?? throw new Fail(500, 'unexpected_failure', 'This project has no key for ID tokens');
        $about = $this->about($user, $scopes);
        if (isset($about['phone'])) {
            $about['phone_number'] = $about['phone'];
            $about['phone_number_verified'] = $about['phone_verified'] ?? false;
        }
        unset($about['phone'], $about['phone_verified'], $about['user_metadata']);
        $claims = ['iss' => $this->settings->issuer(), 'aud' => $client, 'iat' => time(), 'exp' => time() + 3600, 'auth_time' => $signedIn, 'client_id' => $client] + ($nonce === null ? [] : ['nonce' => $nonce]) + $about;
        $text = Jwt::pack(Json::encode(['alg' => 'RS256', 'typ' => 'JWT', 'kid' => self::name(openssl_pkey_get_details($key)['rsa'])])).'.'.Jwt::pack(Json::encode($claims));
        openssl_sign($text, $signature, $key, OPENSSL_ALGO_SHA256);

        return "{$text}.".Jwt::pack($signature);
    }

    /** @param list<string> $scopes @return array<string,mixed> what an app may know about somebody */
    private function about(array $user, array $scopes): array
    {
        $about = ['sub' => $user['id']];
        $more = Json::arrays($user['raw_user_meta_data']);
        $text = function (string ...$names) use ($more): ?string {
            foreach ($names as $name) {
                if (is_string($more[$name] ?? null) && $more[$name] !== '') {
                    return $more[$name];
                }
            }

            return null;
        };
        if (in_array('email', $scopes, true)) {
            $about += array_filter(['email' => $user['email']]) + ($user['email_confirmed_at'] === null ? [] : ['email_verified' => true]);
        }
        if (in_array('profile', $scopes, true)) {
            $about += array_filter(['name' => $text('name') ?? $user['email'], 'picture' => $text('picture', 'avatar_url'), 'preferred_username' => $text('preferred_username', 'username'), 'updated_at' => Time::unix($user['updated_at'])])
                + ['user_metadata' => Json::decode($user['raw_user_meta_data'])];
        }
        if (in_array('phone', $scopes, true)) {
            $about += array_filter(['phone' => $user['phone']]) + ($user['phone_confirmed_at'] === null ? [] : ['phone_verified' => true]);
        }

        return $about;
    }

    public function userInfo(array $user, array $claims): Reply
    {
        $this->mustBeOn();
        $session = $this->sessions->find((string) ($claims['session_id'] ?? ''));

        return Reply::json($this->about($user, explode(' ', (string) ($session['scopes'] ?? ''))), 200, ['cache-control' => 'no-store']);
    }
}
