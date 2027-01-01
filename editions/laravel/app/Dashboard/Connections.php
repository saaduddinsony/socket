<?php

namespace App\Dashboard;

use App\Socket\Address;
use App\Socket\Install;
use App\Socket\Projects;
use Socket\Core\Auth\Limits;
use Socket\Core\Auth\OAuthFail;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Support\Outside;

/**
 * AI tools that connect with a click: the tool sends its person here, who signs in to the dashboard, sees what the
 * tool wants and presses Allow. The tool gets tokens for one project, for reading or also for writing.
 *
 * This is OAuth 2.1 as MCP asks for it: codes with PKCE for apps without a secret, refresh tokens that work once, and
 * tokens that are for one address. What is kept lies in a file next to the settings, where no SQL reaches, and holds
 * only hashes of codes and tokens.
 */
final class Connections
{
    private const READ = 'database:read';

    private const WRITE = 'database:write';

    private const CODE_SECONDS = 60;

    private const TOKEN_SECONDS = 3600;

    /** A connection that nobody uses for so long ends by itself */
    private const IDLE_DAYS = 30;

    /** A refresh token that comes twice within this time was sent again by a bad line. Later it is a copy. */
    private const RETRY_SECONDS = 60;

    private const MOST = 500;

    private const DEAD = 'The code or token is wrong, was used before, or has run out. Sign in again.';

    /** Apps that Socket knows, as their own documents describe them, for a host that cannot read those */
    private const KNOWN = [
        'https://claude.ai/oauth/mcp-oauth-client-metadata' => ['client_name' => 'Claude', 'redirect_uris' => ['https://claude.ai/api/mcp/auth_callback']],
        'https://claude.ai/oauth/claude-code-client-metadata' => ['client_name' => 'Claude Code', 'redirect_uris' => ['http://localhost/callback', 'http://127.0.0.1/callback']],
    ];

    private const NO_SCHEMES = ['javascript', 'data', 'vbscript', 'file', 'blob', 'about', 'ws', 'wss', 'ftp', 'view-source', 'filesystem', 'chrome', 'intent'];

    public function __construct(private Install $install, private Projects $projects, private Accounts $accounts) {}

    // ------------------------------------------------------------------ addresses

    /** This install as an app reaches it, or null without HTTPS: tokens do not travel in the open */
    public function at(): ?string
    {
        $seen = Address::seen();
        $own = rtrim((string) $this->install->get('url'), '/');
        $at = $own !== '' && strcasecmp((string) parse_url($own, PHP_URL_HOST), (string) parse_url($seen, PHP_URL_HOST)) === 0 ? $own : $seen;

        return str_starts_with($at, 'https://') || in_array(parse_url($at, PHP_URL_HOST), ['localhost', '127.0.0.1', '[::1]'], true) ? $at : null;
    }

    private static function pathOf(string $ref): string
    {
        return $ref === 'default' ? '/mcp' : "/projects/{$ref}/mcp";
    }

    /** What an answer without a valid key tells a tool: where its person can sign in */
    public function challenge(string $ref, bool $writes, bool $wrong): string
    {
        $at = $this->at();

        return 'Bearer realm="Socket MCP"'.($at === null ? '' : ", resource_metadata=\"{$at}/.well-known/oauth-protected-resource".self::pathOf($ref).'", scope="'.self::READ.($writes ? ' '.self::WRITE : '').'"'.($wrong ? ', error="invalid_token"' : ''));
    }

    /** What the web asks without signing in: /.well-known/... and /api/mcp/oauth/... */
    public function open(string $method, string $path, Request $request): Reply
    {
        $cors = ['access-control-allow-origin' => '*', 'access-control-allow-methods' => 'GET, POST, OPTIONS', 'access-control-allow-headers' => 'Content-Type, Authorization, MCP-Protocol-Version', 'access-control-max-age' => '3600'];
        if ($method === 'OPTIONS') {
            return Reply::none(204, $cors);
        }
        $at = $this->at();
        try {
            if ($at === null) {
                throw new OAuthFail(404, 'not_found', 'Sign-in is not offered here. It needs HTTPS.');
            }
            if (! str_starts_with($path, '/api/')) {
                return Reply::json($this->about($at, $path), 200, $cors + ['cache-control' => 'public, max-age=300']);
            }
            if ($method !== 'POST') {
                throw new OAuthFail(405, 'invalid_request', 'Use POST');
            }
            if (str_contains(strtolower($request->header('content-type')), 'application/json')) {
                $body = json_decode($request->body(), true);
            } else {
                parse_str($request->body(), $body);
            }
            $body = is_array($body) ? $body : [];
            $answer = match (substr($path, strlen('/api/mcp/oauth/'))) {
                'token' => [$this->token($at, $body), 200],
                'register' => [$this->register($body), 201],
                'revoke' => [$this->revoke($body), 200],
            };

            return Reply::json($answer[0], $answer[1], $cors + ['cache-control' => 'no-store', 'pragma' => 'no-cache']);
        } catch (OAuthFail $fail) {
            return Reply::json(['error' => $fail->errorCode, 'error_description' => $fail->getMessage()], $fail->status, $fail->headers + $cors + ['cache-control' => 'no-store']);
        }
    }

    private function about(string $at, string $path): array
    {
        if (preg_match('#^/\.well-known/oauth-protected-resource(?:/(?:projects/([a-z0-9-]+)/)?mcp)?$#D', $path, $m)) {
            return ['resource' => $at.self::pathOf($m[1] ?? 'default'), 'authorization_servers' => [$at], 'scopes_supported' => [self::READ, self::WRITE], 'bearer_methods_supported' => ['header'], 'resource_name' => 'Socket'];
        }

        return [
            'issuer' => $at, 'authorization_endpoint' => "{$at}/oauth/authorize", 'token_endpoint' => "{$at}/api/mcp/oauth/token", 'registration_endpoint' => "{$at}/api/mcp/oauth/register", 'revocation_endpoint' => "{$at}/api/mcp/oauth/revoke",
            'response_types_supported' => ['code'], 'response_modes_supported' => ['query'], 'grant_types_supported' => ['authorization_code', 'refresh_token'], 'code_challenge_methods_supported' => ['S256'],
            // Apps are public clients: they prove themselves with PKCE, not with a secret
            'token_endpoint_auth_methods_supported' => ['none'], 'revocation_endpoint_auth_methods_supported' => ['none'], 'scopes_supported' => [self::READ, self::WRITE, 'offline_access'],
            'client_id_metadata_document_supported' => true, 'authorization_response_iss_parameter_supported' => true,
        ];
    }

    /** @return ?string the project whose MCP address this is */
    private function projectOf(string $resource, string $at): ?string
    {
        if ($resource === '') {
            return 'default';
        }
        $plain = rtrim(explode('?', $resource, 2)[0], '/');
        if (strncasecmp($plain, "{$at}/", strlen($at) + 1) !== 0 || ! preg_match('#^/(?:projects/([a-z0-9-]+)/)?mcp$#D', substr($plain, strlen($at)), $m)) {
            return null;
        }
        $ref = $m[1] ?? 'default';

        return $this->projects->has($ref) ? $ref : null;
    }

    // ------------------------------------------------------------------ what is kept

    private function all(): array
    {
        return Install::read($this->install->path('apps.php')) ?? [];
    }

    /** @param callable(array):array $change */
    private function change(callable $change): void
    {
        $lock = fopen($this->install->path('apps.lock'), 'c');
        flock($lock, LOCK_EX);
        try {
            $kept = $change($this->all() + ['count' => 0, 'clients' => [], 'connections' => []]);
            $now = time();
            foreach ($kept['connections'] as $id => $row) {
                $tokens = array_filter($row['tokens'], fn ($token) => $token['until'] > $now);
                // Used ones stay for a while: whoever shows one again has a copy
                $used = array_filter($tokens, fn ($token) => isset($token['used']));
                $kept['connections'][$id]['tokens'] = array_diff_key($tokens, array_slice($used, 0, max(0, count($used) - 60), true));
                if (array_filter($tokens, fn ($token) => ! isset($token['used'])) === [] && ($row['code']['until'] ?? 0) < $now) {
                    unset($kept['connections'][$id]);
                }
            }
            Install::write($this->install->path('apps.php'), $kept);
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    /** Changes when the password of a person does, which ends what they have allowed */
    private function stamp(string $id): string
    {
        return hash('sha256', 'connections '.(isset($this->accounts->all()[$id]) ? $this->accounts->all()[$id]['password'] ?? "company {$id}" : random_bytes(16)));
    }

    /** @return ?Who whoever allowed a connection, if that still counts */
    private function giver(array $row): ?Who
    {
        $who = $this->accounts->find($row['by']);
        $entry = $this->install->get('projects', [])[$row['project']] ?? null;

        return $who === null || $who->role !== Who::OWNER || $entry === null || $entry['created_at'] !== $row['project_since'] || ! hash_equals($row['stamp'], $this->stamp($who->id)) ? null : $who;
    }

    // ------------------------------------------------------------------ apps

    private static function isLocal(string $url): bool
    {
        return preg_match('#^http://(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(/|\?|$)#i', $url) === 1;
    }

    private static function isGoodReturn(mixed $url): bool
    {
        if (! is_string($url) || strlen($url) > 2000 || preg_match('/[\s\x00-\x1f<>"\\\\#]/', $url) || ! preg_match('#^([a-z][a-z0-9+.-]{1,62}):#i', $url, $m)) {
            return false;
        }
        $scheme = strtolower($m[1]);
        $parts = parse_url($url);
        if ($parts === false || isset($parts['user']) || isset($parts['pass'])) {
            return false;
        }

        return match ($scheme) {
            'https' => ($parts['host'] ?? '') !== '', 'http' => self::isLocal($url), default => ! in_array($scheme, self::NO_SCHEMES, true)
        };
    }

    /** Letter by letter, apart from the port of a program on the person's own computer, which cannot know it in advance */
    private static function matches(array $declared, mixed $url): bool
    {
        if (! self::isGoodReturn($url)) {
            return false;
        }
        $plain = fn (string $one) => preg_replace('#^(http://(?:localhost|127\.0\.0\.1|\[::1\])):\d+#i', '$1', $one);

        return in_array($url, $declared, true) || (self::isLocal($url) && in_array($plain($url), array_map($plain, array_filter($declared, self::isLocal(...))), true));
    }

    private static function name(mixed $value, string $otherwise): string
    {
        $name = is_string($value) ? mb_substr(trim((string) preg_replace('/\s+/u', ' ', (string) preg_replace('/[\p{C}\p{Zl}\p{Zp}]/u', ' ', $value))), 0, 80) : '';

        return $name === '' ? $otherwise : $name;
    }

    /** An app that Socket cannot recognise must not look on the page like one that it can */
    private static function poses(string $name): bool
    {
        $plain = preg_replace('/[^\p{L}\p{N}]/u', '', mb_strtolower(class_exists(\Normalizer::class) ? (string) \Normalizer::normalize($name, \Normalizer::FORM_KC) : $name));

        return str_starts_with((string) $plain, 'claude');
    }

    /** @return array{id:string,name:string,kind:string,host:?string,redirect_uris:list<string>} */
    private function app(string $id): array
    {
        $no = fn (string $why) => new Fail(400, 'invalid_client', $why);
        if ($id === '') {
            throw $no('The app did not say which app it is');
        }
        if (preg_match('/^sock_[a-f0-9]{32}$/D', $id)) {
            $row = $this->all()['clients'][$id] ?? throw $no('This server does not know the app. It may have registered long ago: remove it in the app and add it again.');

            return ['id' => $id, 'name' => $row['name'], 'kind' => 'registered', 'host' => null, 'redirect_uris' => $row['redirect_uris']];
        }
        $parts = parse_url($id);
        if (strlen($id) > 500 || ! preg_match('#^https://[^\s\#<>"\\\\]+$#D', $id) || $parts === false || in_array($parts['path'] ?? '/', ['', '/'], true) || preg_match('#/\.\.?(/|$)#', $parts['path']) || isset($parts['user'])) {
            throw $no('This server does not know the app');
        }
        $known = self::KNOWN[$id] ?? null;
        try {
            $about = Outside::json('GET', $id);
            $why = match (true) {
                $about === null => "The app description at {$parts['host']} could not be read",
                // Otherwise any page that lets people upload a file could be passed off as an app
                ($about['client_id'] ?? null) !== $id => 'The app description names a different address than its own',
                ! in_array($about['token_endpoint_auth_method'] ?? 'none', ['none'], true) => 'The app asks for a kind of sign-in Socket does not offer',
                ! is_array($about['redirect_uris'] ?? null) || $about['redirect_uris'] === [] || count($about['redirect_uris']) > 20 => 'The app description lists no return address',
                array_filter($about['redirect_uris'], fn ($url) => ! self::isGoodReturn($url)) !== [] => 'The app description lists a return address that is not allowed',
                default => null,
            };
        } catch (\Throwable) {
            $why = "The app description at {$parts['host']} could not be read";
        }
        if ($why !== null) {
            $about = $known ?? throw $no("{$why}.");
        }
        $name = self::name($about['client_name'] ?? null, $parts['host']);

        return ['id' => $id, 'name' => $known === null && self::poses($name) ? $parts['host'] : $name, 'kind' => $known === null ? 'metadata' : 'known', 'host' => $parts['host'], 'redirect_uris' => array_values($about['redirect_uris'])];
    }

    /** An app names itself. That gives it the right to ask, and nothing else. */
    private function register(array $body): array
    {
        $no = fn (string $why) => new OAuthFail(400, 'invalid_client_metadata', $why);
        $limits = new Limits($this->projects->find('default'));
        try {
            $limits->check('app-register', Address::ip(), 10);
        } catch (Fail $fail) {
            throw new OAuthFail(429, 'slow_down', 'Too many apps registered from here. Try again later.', headers: $fail->headers);
        }
        $limits->hit('app-register', Address::ip(), 3600);
        $urls = $body['redirect_uris'] ?? null;
        if (! is_array($urls) || $urls === [] || count($urls) > 10) {
            throw $no('redirect_uris must list between 1 and 10 addresses');
        }
        if (array_filter($urls, fn ($url) => ! self::isGoodReturn($url)) !== []) {
            throw $no('Every redirect_uri must be an https address, an http://localhost address or an app scheme');
        }
        if (($body['token_endpoint_auth_method'] ?? 'none') !== 'none') {
            throw $no('Only token_endpoint_auth_method "none" is offered');
        }
        if (isset($body['grant_types']) && (! is_array($body['grant_types']) || array_filter($body['grant_types'], fn ($one) => ! in_array($one, ['authorization_code', 'refresh_token'], true)) !== [])) {
            throw $no('Only authorization_code and refresh_token are offered');
        }
        $name = self::name($body['client_name'] ?? null, 'An app');
        $row = ['name' => self::poses($name) ? 'An app' : $name, 'redirect_uris' => array_values(array_unique($urls)), 'at' => time()];
        $id = 'sock_'.bin2hex(random_bytes(16));
        $this->change(function (array $kept) use ($id, $row) {
            $used = array_flip(array_column($kept['connections'], 'client_id'));
            // Those that led to no connection go after a day, and the oldest of them at once when there are too many
            $kept['clients'] = array_filter($kept['clients'], fn ($other, $name) => isset($used[$name]) || $other['at'] > time() - 86_400, ARRAY_FILTER_USE_BOTH);
            foreach ($kept['clients'] as $name => $other) {
                if (count($kept['clients']) < self::MOST) {
                    break;
                }
                if (! isset($used[$name])) {
                    unset($kept['clients'][$name]);
                }
            }
            if (count($kept['clients']) >= self::MOST) {
                throw new OAuthFail(503, 'temporarily_unavailable', 'This server has as many registered apps in use as it keeps. Disconnect one first.');
            }
            $kept['clients'][$id] = $row;

            return $kept;
        });

        return ['client_id' => $id, 'client_id_issued_at' => $row['at'], 'client_name' => $row['name'], 'redirect_uris' => $row['redirect_uris'], 'grant_types' => ['authorization_code', 'refresh_token'], 'response_types' => ['code'], 'token_endpoint_auth_method' => 'none'];
    }

    // ------------------------------------------------------------------ the question to the owner

    /** What the page shows (GET), and what the owner decided (POST). The request is read anew each time, never taken from the page. */
    public function ask(string $method, array $body, Who $who): Reply
    {
        $at = $this->at() ?? throw new Fail(404, 'not_found', 'Connecting apps needs an HTTPS address for this server.');
        $sent = $method === 'GET' ? $_GET : (is_array($body['request'] ?? null) ? $body['request'] : []);
        $get = fn (string $name) => is_string($sent[$name] ?? null) ? $sent[$name] : '';
        $no = fn (string $why) => new Fail(400, 'invalid_request', $why);
        $app = $this->app($get('client_id'));
        $to = $get('redirect_uri');
        if (! self::matches($app['redirect_uris'], $to)) {
            throw $no("{$app['name']} asked to be sent to an address it has not declared.");
        }
        if ($get('response_type') !== 'code') {
            throw $no('The app asked for a kind of sign-in Socket does not offer.');
        }
        if (! preg_match('/^[A-Za-z0-9_-]{43}$/D', $get('code_challenge')) || $get('code_challenge_method') !== 'S256') {
            throw $no('The app did not protect this sign-in the way Socket requires (PKCE with S256).');
        }
        if (strlen($get('state')) > 1000) {
            throw $no('The app sent more than Socket accepts.');
        }
        $ref = $this->projectOf($get('resource'), $at) ?? throw $no('The app asked for an address that is not a project on this server. Check the MCP address you gave it.');
        $entry = $this->install->get('projects')[$ref];
        $asksToWrite = in_array(self::WRITE, preg_split('/\s+/', $get('scope')), true);
        if ($method === 'GET') {
            $parts = parse_url($to);
            $port = isset($parts['port']) ? ":{$parts['port']}" : '';

            return Reply::json([
                'app' => ['name' => $app['name'], 'kind' => $app['kind'], 'host' => $app['host']], 'returnsToThisComputer' => self::isLocal($to),
                'returnsTo' => preg_match('#^https?:#i', $to) ? $parts['host'].$port : $parts['scheme'].'://'.($parts['host'] ?? ''), 'project' => ['ref' => $ref, 'name' => $entry['name']], 'asksToWrite' => $asksToWrite,
                'mayApproveRead' => true, 'mayApproveWrite' => true, 'idleDays' => self::IDLE_DAYS, 'signedInAs' => $who->username,
            ], 200, ['cache-control' => 'no-store']);
        }
        $back = fn (array $more) => Reply::json(['redirect_to' => $to.(str_contains($to, '?') ? '&' : '?').http_build_query($more + ($get('state') === '' ? [] : ['state' => $get('state')]) + ['iss' => $at], '', '&', PHP_QUERY_RFC3986)], 200, ['cache-control' => 'no-store']);
        $decision = $body['decision'] ?? null;
        if ($decision === 'deny') {
            return $back(['error' => 'access_denied']);
        }
        if ($decision !== 'allow') {
            throw $no('decision must be allow or deny');
        }
        $code = rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
        $now = time();
        $row = [
            'client_id' => $app['id'], 'name' => $app['name'], 'kind' => $app['kind'], 'host' => $app['host'], 'redirect_uri' => $to, 'project' => $ref, 'project_since' => $entry['created_at'],
            // Writing is given only where the app asked for it and the owner ticked it
            'write' => $asksToWrite && ($body['write'] ?? false) === true, 'by' => $who->id, 'label' => $who->username, 'stamp' => $this->stamp($who->id), 'created_at' => $now, 'used_at' => null,
            'code' => ['hash' => hash('sha256', $code), 'challenge' => $get('code_challenge'), 'until' => $now + self::CODE_SECONDS], 'tokens' => [],
        ];
        $this->change(function (array $kept) use ($row) {
            if (count($kept['connections']) >= self::MOST) {
                throw new Fail(400, 'too_many', 'This server keeps '.self::MOST.' connected apps. Disconnect one first.');
            }
            $kept['connections'][++$kept['count']] = $row;

            return $kept;
        });

        return $back(['code' => $code]);
    }

    /** @return list<array> the connections that work now, newest first */
    public function list(): array
    {
        $date = fn (?int $time) => $time === null ? null : gmdate('Y-m-d\TH:i:s\Z', $time);
        $list = [];
        foreach ($this->all()['connections'] ?? [] as $id => $row) {
            $until = max([0, ...array_column(array_filter($row['tokens'], fn ($token) => $token['kind'] === 'refresh' && ! isset($token['used'])), 'until')]);
            if ($until > time() && $this->giver($row) !== null) {
                $list[] = ['id' => (int) $id, 'app_name' => $row['name'], 'app_kind' => $row['kind'], 'app_host' => $row['host'], 'project_ref' => $row['project'], 'access' => $row['write'] ? 'write' : 'read', 'approved_by' => $row['label'], 'created_at' => $date($row['created_at']), 'last_used_at' => $date($row['used_at']), 'expires_at' => $date($until)];
            }
        }

        return array_reverse($list);
    }

    public function end(string $id): bool
    {
        $gone = false;
        $this->change(function (array $kept) use ($id, &$gone) {
            $gone = isset($kept['connections'][$id]);
            unset($kept['connections'][$id]);

            return $kept;
        });

        return $gone;
    }

    // ------------------------------------------------------------------ tokens

    private function token(string $at, array $body): array
    {
        $get = fn (string $name) => is_string($body[$name] ?? null) ? $body[$name] : '';
        $grant = $get('grant_type');
        if (! in_array($grant, ['authorization_code', 'refresh_token'], true)) {
            throw new OAuthFail(400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are offered');
        }
        $with = $grant === 'refresh_token' ? 'refresh_token' : 'code';
        if ($get($with) === '' || $get('client_id') === '' || ($with === 'code' && ! preg_match('/^[A-Za-z0-9._~-]{43,128}$/D', $get('code_verifier')))) {
            throw new OAuthFail(400, 'invalid_request', $with === 'code' ? 'code, code_verifier and client_id are required' : 'refresh_token and client_id are required');
        }
        $hash = hash('sha256', $get($with));
        $answer = null;
        $this->change(function (array $kept) use ($get, $with, $hash, $at, &$answer) {
            $now = time();
            foreach ($kept['connections'] as $id => $row) {
                $token = $row['tokens'][$hash] ?? null;
                if ($with === 'code' ? ! hash_equals($row['code']['hash'], $hash) : ($token['kind'] ?? '') !== 'refresh') {
                    continue;
                }
                if ($with === 'code') {
                    // A code that comes twice has leaked, and what was made with it ends
                    $good = ! isset($row['code']['used']) && $row['code']['until'] >= $now && hash_equals($row['code']['challenge'], rtrim(strtr(base64_encode(hash('sha256', $get('code_verifier'), true)), '+/', '-_'), '='))
                        && in_array($get('redirect_uri'), ['', $row['redirect_uri']], true);
                } elseif (isset($token['used']) && $token['used'] > $now - self::RETRY_SECONDS) {
                    return $kept;
                } else {
                    $good = ! isset($token['used']) && $token['until'] > $now;
                }
                if (! $good || $get('client_id') !== $row['client_id'] || ($get('resource') !== '' && $this->projectOf($get('resource'), $at) !== $row['project']) || $this->giver($row) === null) {
                    unset($kept['connections'][$id]);

                    return $kept;
                }
                [$access, $refresh] = ['sbp_oauth_'.bin2hex(random_bytes(20)), 'sbr_'.bin2hex(random_bytes(32))];
                if ($with === 'code') {
                    $row['code']['used'] = $now;
                } else {
                    $row['tokens'][$hash]['used'] = $now;
                }
                $row['tokens'][hash('sha256', $access)] = ['kind' => 'access', 'until' => $now + self::TOKEN_SECONDS];
                $row['tokens'][hash('sha256', $refresh)] = ['kind' => 'refresh', 'until' => $now + self::IDLE_DAYS * 86_400];
                $row['used_at'] = $now;
                $kept['connections'][$id] = $row;
                $answer = ['access_token' => $access, 'token_type' => 'Bearer', 'expires_in' => self::TOKEN_SECONDS, 'refresh_token' => $refresh, 'scope' => self::READ.($row['write'] ? ' '.self::WRITE : '')];

                return $kept;
            }

            return $kept;
        });

        return $answer ?? throw new OAuthFail(400, 'invalid_grant', self::DEAD);
    }

    /** Whoever holds a token of a connection may end it. The answer never tells whether there was one. */
    private function revoke(array $body): \stdClass
    {
        [$token, $client] = [$body['token'] ?? null, $body['client_id'] ?? null];
        if (! is_string($token) || ! is_string($client)) {
            throw new OAuthFail(400, 'invalid_request', 'token and client_id are required');
        }
        $hash = hash('sha256', $token);
        foreach ($this->all()['connections'] ?? [] as $id => $row) {
            if (isset($row['tokens'][$hash]) && $row['client_id'] === $client) {
                $this->end((string) $id);
            }
        }

        return new \stdClass;
    }

    /** What the token of a connected app allows, or null when it allows nothing */
    public function read(string $token): ?Grant
    {
        if (! preg_match('/^sbp_oauth_[a-f0-9]{40}$/D', $token)) {
            return null;
        }
        $hash = hash('sha256', $token);
        foreach ($this->all()['connections'] ?? [] as $id => $row) {
            $found = $row['tokens'][$hash] ?? null;
            if ($found === null) {
                continue;
            }
            $who = $found['kind'] === 'access' && $found['until'] > time() ? $this->giver($row) : null;
            if ($who === null) {
                return null;
            }
            if (($row['used_at'] ?? 0) < time() - 300) {
                $this->change(function (array $kept) use ($id) {
                    if (isset($kept['connections'][$id])) {
                        $kept['connections'][$id]['used_at'] = time();
                    }

                    return $kept;
                });
            }

            return new Grant((int) $id, $row['name'], $who, [$row['project']], ['projects_read', 'database_read', ...($row['write'] ? ['database_write'] : [])]);
        }

        return null;
    }
}
