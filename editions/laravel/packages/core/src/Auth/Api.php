<?php

namespace Socket\Core\Auth;

use Socket\Core\Access;
use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Sign-in at /auth/v1, as the Supabase libraries speak to it. */
final class Api
{
    private Settings $settings;

    private Users $users;

    private Sessions $sessions;

    private Links $links;

    private Request $request;

    /** @var array<string,mixed> */
    private array $body = [];

    public function __construct(private Project $project)
    {
        $this->settings = new Settings($project);
        $this->users = new Users($project, $this->settings);
        $this->sessions = new Sessions($project, $this->settings, $this->users);
        $this->links = new Links($project, $this->settings);
    }

    public function handle(Request $request): Reply
    {
        $this->request = $request;
        $this->users->ip = $request->ip;
        try {
            $reply = $this->route($request->method, rtrim($request->path, '/') ?: '/');
        } catch (Fail $fail) {
            $reply = $this->failed($fail);
        }

        return $reply;
    }

    private function failed(Fail $fail): Reply
    {
        if ($fail instanceof OAuthFail) {
            return Reply::json(['error' => $fail->errorCode, 'error_description' => $fail->getMessage()], $fail->status, ['cache-control' => 'no-store']);
        }
        // Libraries since 2024 ask for errors whose code is a word
        if ($this->request->header('x-supabase-api-version') >= '2024-01-01') {
            return Reply::json(['code' => $fail->errorCode, 'message' => $fail->getMessage()] + ($fail->errorCode === 'weak_password' ? ['weak_password' => ['reasons' => ['length']]] : []), $fail->status, $fail->headers + ['x-supabase-api-version' => '2024-01-01']);
        }

        return Reply::json(['code' => $fail->status, 'error_code' => $fail->errorCode, 'msg' => $fail->getMessage()], $fail->status, $fail->headers);
    }

    private function route(string $method, string $path): Reply
    {
        // A browser on its way back from a mail or a provider brings no key
        $open = match (true) {
            $path === '/verify' && $method === 'GET' => fn () => $this->followLink(),
            $path === '/authorize' && $method === 'GET' => fn () => $this->authorize(),
            $path === '/callback' => fn () => $this->callback(),
            $path === '/sso/saml/metadata' && $method === 'GET' => function () {
                $sso = $this->companies();

                return $sso->metadata(in_array($this->request->param('download'), ['true', '1'], true));
            },
            $path === '/sso/saml/acs' && $method === 'POST' => fn () => $this->fromCompany(),
            $path === '/.well-known/jwks.json' => fn () => $this->server()->keys(),
            $path === '/.well-known/openid-configuration' => fn () => $this->server()->discovery(),
            $path === '/.well-known/oauth-authorization-server' => function () {
                $this->server()->mustBeOn();

                return $this->server()->discovery();
            },
            // Apps of others have no key of this project
            $path === '/oauth/authorize' && $method === 'GET' => fn () => $this->server()->authorize($this->request),
            $path === '/oauth/token' && $method === 'POST' => fn () => $this->server()->token($this->request, $this->form()),
            $path === '/oauth/clients/register' && $method === 'POST' => fn () => $this->server()->registerItself($this->request->ip, $this->request->fields()),
            $path === '/oauth/userinfo' && in_array($method, ['GET', 'POST'], true) => fn () => $this->server()->userInfo(...$this->signedIn(true)),
            default => null,
        };
        $guard = new Guard($this->project, $this->settings);
        if ($open !== null) {
            $guard->check("{$method} {$path}", $this->request, []);

            return $open();
        }
        $this->needKey();
        if ($method === 'POST' || $method === 'PUT' || $method === 'PATCH' || $method === 'DELETE') {
            $this->body = $this->request->fields();
        }
        if (str_starts_with($path, '/admin/') || $path === '/invite') {
            return (new Admin($this->project, $this->settings, $this->users, $this->sessions, $this->links))->handle($this->request, $path, $this->body);
        }

        $guard->check("{$method} {$path}", $this->request, $this->body);

        return match (true) {
            $path === '/health' => Reply::json(['version' => 'socket', 'name' => 'GoTrue', 'description' => 'GoTrue is a user registration and authentication API']),
            $path === '/settings' => Reply::json($this->publicSettings()),
            "{$method} {$path}" === 'POST /signup' => $this->signup(),
            "{$method} {$path}" === 'POST /token' => $this->token(),
            "{$method} {$path}" === 'POST /otp', "{$method} {$path}" === 'POST /magiclink' => $this->otp(),
            "{$method} {$path}" === 'POST /recover' => $this->recover(),
            "{$method} {$path}" === 'POST /resend' => $this->resend(),
            "{$method} {$path}" === 'POST /verify' => $this->verify(),
            "{$method} {$path}" === 'POST /logout' => $this->logout(),
            "{$method} {$path}" === 'GET /user' => $this->answerUser($this->signedIn(true)[0]),
            "{$method} {$path}" === 'PUT /user' => $this->updateUser(),
            "{$method} {$path}" === 'GET /reauthenticate' => $this->reauthenticate(),
            "{$method} {$path}" === 'GET /user/identities/authorize' => $this->linkIdentity(),
            $method === 'DELETE' && preg_match('#^/user/identities/([^/]+)$#', $path, $m) === 1 => $this->unlinkIdentity($m[1]),
            $method === 'POST' && $path === '/factors' => $this->mfa(fn (Mfa $mfa, array $user, array $claims) => $mfa->enroll($user, $claims, $this->body)),
            $method === 'POST' && preg_match('#^/factors/([^/]+)/challenge$#', $path, $m) === 1 => $this->mfa(fn (Mfa $mfa, array $user) => $mfa->challenge($user, $m[1], $this->request->ip, $this->body)),
            $method === 'POST' && preg_match('#^/factors/([^/]+)/verify$#', $path, $m) === 1 => $this->mfa(function (Mfa $mfa, array $user, array $claims) use ($m) {
                $factor = $mfa->verify($user, $m[1], $this->body);
                $this->audit('verification_attempted', $user);

                return $this->sessions->raise($user, (string) ($claims['session_id'] ?? ''), $factor['factor_type'] === 'phone' ? 'mfa/phone' : 'totp', $factor['id']);
            }),
            $method === 'DELETE' && preg_match('#^/factors/([^/]+)$#', $path, $m) === 1 => $this->mfa(fn (Mfa $mfa, array $user, array $claims) => $mfa->unenroll($user, $claims, $m[1])),
            str_starts_with($path, '/passkeys') => $this->passkeys($method, rtrim(substr($path, 9), '/')),
            "{$method} {$path}" === 'POST /sso' => $this->toCompany(),
            preg_match('#^/oauth/authorizations/([^/]+)(/consent)?$#D', $path, $m) === 1 && $method === (isset($m[2]) ? 'POST' : 'GET') => isset($m[2])
                ? $this->server()->decide($this->request, rawurldecode($m[1]), $this->signedIn()[0], $this->body) : $this->server()->details($this->request, rawurldecode($m[1]), $this->signedIn()[0]),
            $path === '/user/oauth/grants' && in_array($method, ['GET', 'DELETE'], true) => $this->server()->grants($method, $this->request, $this->signedIn()[0]),
            default => throw new Fail(404, 'not_found', 'There is nothing at this address'),
        };
    }

    private function needKey(): void
    {
        $access = new Access($this->project);
        $key = $this->request->header('apikey') ?: ($this->request->param('apikey') ?? '');
        if ($access->keyRole($key !== '' ? $key : Access::bearer($this->request)) === null) {
            throw new Fail(401, 'no_authorization', $key === '' ? 'No API key found in request' : 'Invalid API key');
        }
    }

    private function publicSettings(): array
    {
        $providers = $this->providers();
        $external = [];
        foreach (Providers::NAMES as $name) {
            $external[$name] = match ($name) {
                'anonymous_users' => $this->settings->on('EXTERNAL_ANONYMOUS_USERS_ENABLED'), 'email' => $this->settings->on('EXTERNAL_EMAIL_ENABLED'), 'phone' => $this->settings->on('EXTERNAL_PHONE_ENABLED'), default => $providers->isOn($name)
            };
        }

        return ['external' => $external, 'disable_signup' => $this->settings->on('DISABLE_SIGNUP'), 'mailer_autoconfirm' => $this->settings->on('MAILER_AUTOCONFIRM'), 'phone_autoconfirm' => $this->settings->on('SMS_AUTOCONFIRM'), 'sms_provider' => (string) $this->settings->get('SMS_PROVIDER'), 'saml_enabled' => $this->settings->on('SAML_ENABLED')];
    }

    private function providers(): Providers
    {
        return new Providers($this->settings, $this->project->setting('auth_providers', []));
    }

    private function audit(string $action, ?array $user, array $more = []): void
    {
        $this->users->audit($action, $user, $this->request->ip, $more);
    }

    private function text(string $name): string
    {
        $value = $this->body[$name] ?? '';

        return is_scalar($value) ? (string) $value : '';
    }

    private function redirectTo(): ?string
    {
        return $this->request->param('redirect_to') ?? ($this->request->header('redirect_to') ?: null);
    }

    private function start(array $user, string $method, ?string $provider = null, ?int $until = null): array
    {
        $this->audit('login', $user, ['provider' => $provider ?? $method]);

        return $this->sessions->start($user, $method, $this->request->ip, $this->request->header('user-agent'), $provider, $until);
    }

    // ------------------------------------------------------------------ who asks

    /** @return array{0:array,1:array} the user and the claims of the token */
    private function server(): OAuthServer
    {
        return new OAuthServer($this->project, $this->settings, $this->users, $this->sessions);
    }

    /** What an app sends when it asks for tokens: a form, or JSON */
    private function form(): array
    {
        if (str_contains(strtolower($this->request->header('content-type')), 'application/json')) {
            return $this->request->fields();
        }
        parse_str($this->request->body(), $fields);

        return $fields;
    }

    /** @param bool $apps whether the token of an app that somebody signed in to with this project is enough */
    private function signedIn(bool $apps = false): array
    {
        $token = Access::bearer($this->request);
        if ($token === '') {
            throw new Fail(401, 'no_authorization', 'This endpoint requires a valid Bearer token');
        }
        $claims = (new Access($this->project))->claims($token);
        if ($claims === null || \Socket\Core\Support\Jwt::expired($claims)) {
            throw new Fail(403, 'bad_jwt', $claims === null ? 'invalid JWT: unable to parse or verify signature' : 'invalid JWT: token is expired');
        }
        $user = is_string($claims['sub'] ?? null) ? $this->users->find($claims['sub']) : null;
        if ($user === null) {
            throw new Fail(403, isset($claims['sub']) ? 'user_not_found' : 'bad_jwt', isset($claims['sub']) ? 'User from sub claim in JWT does not exist' : 'invalid claim: missing sub claim');
        }
        if (Users::isBanned($user)) {
            throw new Fail(403, 'user_banned', 'User is banned');
        }
        if (isset($claims['client_id']) && ! isset($claims['session_id'])) {
            throw new Fail(403, 'bad_jwt', 'invalid JWT: OAuth client tokens must reference a session');
        }
        if (isset($claims['session_id'])) {
            $session = $this->sessions->find((string) $claims['session_id']);
            if ($session === null || $session['user_id'] !== $user['id']) {
                throw new Fail(403, 'session_not_found', 'Session from session_id claim in JWT does not exist');
            }
            if ($session['oauth_client_id'] !== null && ! $apps) {
                throw new Fail(403, 'no_authorization', 'OAuth client access tokens are not allowed to access this endpoint');
            }
            // What the session has now counts, not what the token said when it was made
            $claims['aal'] = $session['aal'];
        }

        return [$user, $claims];
    }

    private function answerUser(array $user): Reply
    {
        return Reply::json($this->users->show($user));
    }

    private function passkeys(string $method, string $path): Reply
    {
        $keys = new Passkeys($this->project, $this->settings, $this->users);
        $asked = "{$method} {$path}";
        if ($asked === 'POST /authentication/options') {
            return Reply::json($keys->begin());
        }
        if ($asked === 'POST /authentication/verify') {
            return Reply::json($this->start($keys->finish(self::plain($this->body)), 'passkey'));
        }
        [$user, $claims] = $this->signedIn();

        return match (true) {
            $asked === 'GET ' => Reply::json(array_map(Passkeys::show(...), $keys->all($user['id']))),
            $asked === 'POST /registration/options' => Reply::json($keys->register($user, $claims)),
            $asked === 'POST /registration/verify' => Reply::json($keys->registered($user, $claims, self::plain($this->body))),
            $method === 'PATCH' => Reply::json($keys->rename($user, ltrim($path, '/'), $this->body)),
            $method === 'DELETE' => (function () use ($keys, $user, $path) {
                $keys->remove($user['id'], ltrim($path, '/'));

                return Reply::none(204);
            })(),
            default => throw new Fail(404, 'not_found', 'There is nothing at this address'),
        };
    }

    private static function plain(array $body): array
    {
        return json_decode(\Socket\Core\Support\Json::encode((object) $body), true);
    }

    private function mfa(\Closure $work): Reply
    {
        [$user, $claims] = $this->signedIn();

        return Reply::json($work(new Mfa($this->project, $this->settings, $this->users, $this->links, $this->sessions), $user, $claims));
    }

    // ------------------------------------------------------------------ signing up

    private function mayJoin(): void
    {
        if ($this->settings->on('DISABLE_SIGNUP')) {
            throw new Fail(422, 'signup_disabled', 'Signups not allowed for this instance');
        }
    }

    /** The flow of an app that swaps a code for the session, or null */
    private function flow(array $more = []): ?string
    {
        $challenge = $this->text('code_challenge');
        if ($challenge === '') {
            return null;
        }
        $method = strtolower($this->text('code_challenge_method')) ?: 'plain';
        if (! preg_match('/^[A-Za-z0-9._~-]{43,128}$/', $challenge) || ! in_array($method, ['s256', 'plain'], true)) {
            throw new Fail(400, 'validation_failed', 'code challenge does not have the expected format');
        }

        return $this->links->flow(['code_challenge' => $challenge, 'code_challenge_method' => $method] + $more, max(600, $this->settings->number('MAILER_OTP_EXP')));
    }

    private function metadata(): array
    {
        return Users::plain(Json::decode(Json::encode($this->body['data'] ?? new \stdClass)));
    }

    private function signup(): Reply
    {
        $limits = new Limits($this->project);
        $limits->check('signup', $this->request->ip, 100);
        if ($this->text('email') === '' && $this->text('phone') === '') {
            if (! $this->settings->on('EXTERNAL_ANONYMOUS_USERS_ENABLED')) {
                throw new Fail(422, 'anonymous_provider_disabled', 'Anonymous sign-ins are disabled');
            }
            $this->mayJoin();
            $limits->hit('signup', $this->request->ip, 3600);
            $user = $this->users->create(['is_anonymous' => true, 'raw_user_meta_data' => $this->metadata()], []);

            return Reply::json($this->start($user, 'anonymous'));
        }
        if ($this->text('email') === '') {
            return $this->signupByPhone($limits);
        }
        if (! $this->settings->on('EXTERNAL_EMAIL_ENABLED')) {
            throw new Fail(400, 'email_provider_disabled', 'Email signups are disabled');
        }
        $this->mayJoin();
        $limits->hit('signup', $this->request->ip, 3600);
        $email = Users::email($this->body['email']);
        $password = $this->users->checkPassword($this->body['password'] ?? null);
        $confirmed = $this->settings->on('MAILER_AUTOCONFIRM');
        if (! $confirmed) {
            $this->links->mayMail('signup', $email);
        }
        // The same is looked at and done for an address that is taken, so neither a refusal nor the time tells it
        [$data, $to, $flow] = [$this->metadata(), $this->redirectTo(), $confirmed ? null : $this->flow()];
        $hash = Users::hash($password);
        $build = function (string $email) use ($data, $hash, $confirmed) {
            $id = Uuid::v4();

            return [[
                'id' => $id, 'email' => $email, 'encrypted_password' => $hash, 'raw_user_meta_data' => $data + ['sub' => $id, 'email' => $email, 'email_verified' => $confirmed, 'phone_verified' => false],
                $confirmed ? 'email_confirmed_at' : 'confirmation_sent_at' => Time::now(),
            ], [Users::emailIdentity($id, $email, $confirmed)]];
        };
        $there = $this->users->byEmail($email);
        if ($there !== null && ($there['email_confirmed_at'] !== null || $confirmed)) {
            if ($confirmed) {
                throw new Fail(422, 'user_already_exists', 'User already registered');
            }

            // Nobody learns from this answer who already has an account
            $this->again($there, 'email', $email, $build);

            return Reply::json($this->pretend('email', $email));
        }
        $user = $there === null ? $this->joins('email', ...$build($email)) : $this->again($there, 'email', $email, $build, ['confirmation_sent_at' => Time::now()]);
        if ($confirmed) {
            return Reply::json($this->start($user, 'password'));
        }
        $this->links->later(fn () => $this->links->send($user, 'signup', $email, $to, $flow));

        return $this->answerUser($user);
    }

    private function needPhones(string $message = 'Unsupported phone provider'): void
    {
        if (! $this->settings->on('EXTERNAL_PHONE_ENABLED')) {
            throw new Fail(400, 'phone_provider_disabled', $message);
        }
    }

    private function signupByPhone(Limits $limits): Reply
    {
        $this->needPhones('Phone signups are disabled');
        $this->mayJoin();
        $limits->hit('signup', $this->request->ip, 3600);
        $phone = Users::phone($this->body['phone']);
        $channel = Texts::channel($this->body['channel'] ?? null);
        $password = $this->users->checkPassword($this->body['password'] ?? null);
        $confirmed = $this->settings->on('SMS_AUTOCONFIRM');
        if (! $confirmed) {
            $this->links->texts->may($phone);
        }
        $data = $this->metadata();
        $hash = Users::hash($password);
        $build = function (string $phone) use ($data, $hash, $confirmed) {
            $id = Uuid::v4();

            return [[
                'id' => $id, 'phone' => $phone, 'encrypted_password' => $hash, 'raw_user_meta_data' => $data + ['sub' => $id, 'phone' => $phone, 'email_verified' => false, 'phone_verified' => $confirmed],
                $confirmed ? 'phone_confirmed_at' : 'confirmation_sent_at' => Time::now(),
            ], [Users::phoneIdentity($id, $phone, $confirmed)]];
        };
        $there = $this->users->byPhone($phone);
        if ($there !== null && $confirmed) {
            throw new Fail(422, 'user_already_exists', 'User already registered');
        }
        if ($there !== null && $there['phone_confirmed_at'] !== null) {
            $this->again($there, 'phone', $phone, $build);

            return Reply::json($this->pretend('phone', $phone));
        }
        $user = $there === null ? $this->joins('phone', ...$build($phone)) : $this->again($there, 'phone', $phone, $build, ['confirmation_sent_at' => Time::now()]);
        if ($confirmed) {
            return Reply::json($this->start($user, 'password'));
        }
        $this->links->later(fn () => $this->links->text($user, 'sms', $phone, $channel));

        return $this->answerUser($user);
    }

    /** Somebody new, with a line in the log of sign-ins. Both are there, or neither. */
    private function joins(string $by, array $row, array $identities): array
    {
        return $this->users->create($row, $identities, fn (array $user) => $this->audit('user_signedup', $user, ['provider' => $by]));
    }

    /** Signs up an address that has an account: the same work as for a new one, and nothing comes of it. @return array the account */
    private function again(array $there, string $by, string $to, callable $build, array $set = []): array
    {
        $this->users->rehearse($to, $build, function (array $user) use ($by) {
            $this->audit('user_signedup', $user, ['provider' => $by]);
            $this->answerUser($user);
        }, function () use (&$there, $by, $set) {
            $this->audit('user_repeated_signup', $there, ['provider' => $by]);
            $set === [] || $there = $this->users->update($there['id'], $set);
        }, true);

        return $there;
    }

    private function pretend(string $by, string $to): array
    {
        $now = Time::zulu(Time::now());

        return ['id' => Uuid::v4(), 'aud' => 'authenticated', 'role' => 'authenticated', 'email' => $by === 'email' ? $to : '', 'phone' => $by === 'phone' ? $to : '', 'confirmation_sent_at' => $now, 'app_metadata' => ['provider' => $by, 'providers' => [$by]],
            'user_metadata' => new \stdClass, 'identities' => [], 'created_at' => $now, 'updated_at' => $now, 'is_anonymous' => false];
    }

    // ------------------------------------------------------------------ signing in

    private function token(): Reply
    {
        $kind = $this->request->param('grant_type') ?? '';
        if ($this->body === [] && $this->request->contentType()[0] === 'application/x-www-form-urlencoded') {
            foreach ((new Request('POST', '', $this->request->body()))->pairs() as [$name, $value]) {
                $this->body[$name] = $value;
            }
        }

        return Reply::json(match ($kind) {
            'password' => $this->password(),
            'refresh_token' => $this->sessions->refresh($this->text('refresh_token')),
            'pkce' => $this->pkce(),
            'id_token' => $this->idToken(),
            'web3' => $this->wallet(),
            default => throw new Fail(400, 'validation_failed', 'unsupported_grant_type'),
        }, 200, ['cache-control' => 'no-store']);
    }

    private function password(): array
    {
        $wrong = new Fail(400, 'invalid_credentials', 'Invalid login credentials');
        if ($this->text('email') !== '') {
            $name = mb_strtolower(trim($this->text('email')));
            $user = $this->users->byEmail($name);
            if (! $this->settings->on('EXTERNAL_EMAIL_ENABLED')) {
                throw new Fail(422, 'email_provider_disabled', 'Email logins are disabled');
            }
        } elseif ($this->text('phone') !== '') {
            $name = Users::phone($this->text('phone'));
            $user = $this->users->byPhone($name);
            if (! $this->settings->on('EXTERNAL_PHONE_ENABLED')) {
                throw new Fail(422, 'phone_provider_disabled', 'Phone logins are disabled');
            }
        } else {
            throw new Fail(400, 'validation_failed', 'missing email or phone');
        }
        $limits = new Limits($this->project);
        $most = max(3, $this->settings->number('RATE_LIMIT_WRONG_PASSWORDS'));
        // One account from one address, one account from anywhere, and one address for all accounts
        $doors = [["{$name}|{$this->request->ip}", $most, 300], ["account|{$name}", $most * 20, 3600], ["address|{$this->request->ip}", $most * 30, 600]];
        foreach ($doors as [$who, $times]) {
            $limits->check('password', $who, $times);
        }
        $password = $this->text('password');
        $hash = $user['encrypted_password'] ?? '';
        // The same work is done for an account that is not there, so the time it takes tells nothing
        $right = password_verify($password, $hash ?: '$2y$10$abcdefghijklmnopqrstuuMZfE0ZcOYgPzP7uUmbxoZqgbHs2fHIu') && $hash !== '' && $user !== null;
        if (! $right) {
            foreach ($doors as [$who, , $seconds]) {
                $limits->hit('password', $who, $seconds);
            }
            if ($user !== null) {
                // After the answer, so that the time it takes does not tell that there is an account
                $this->links->later(fn () => $this->tried($user, false));
            }
            throw $wrong;
        }
        $this->tried($user, true);
        if (Users::isBanned($user)) {
            throw new Fail(400, 'user_banned', 'User is banned');
        }
        if ($this->text('email') === '') {
            if ($user['phone_confirmed_at'] === null) {
                throw new Fail(400, 'phone_not_confirmed', 'Phone not confirmed');
            }
        } elseif ($user['email_confirmed_at'] === null && $user['phone_confirmed_at'] === null && ! $this->settings->on('MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS')) {
            throw new Fail(400, 'email_not_confirmed', 'Email not confirmed');
        }
        $limits->clear('password', $doors[0][0]);
        if (password_needs_rehash($hash, PASSWORD_BCRYPT, ['cost' => 10]) && strlen($password) <= 72 && ! str_starts_with($hash, '$2')) {
            $user = $this->users->update($user['id'], ['encrypted_password' => Users::hash($password)]);
        }

        return $this->start($user, 'password');
    }

    /** Lets the app's own function decide about a try with a password */
    private function tried(array $user, bool $right): void
    {
        if (! $this->settings->on('HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED')) {
            return;
        }
        $answer = (new Hook($this->project, $this->settings))->decide('PASSWORD_VERIFICATION_ATTEMPT', ['user_id' => $user['id'], 'valid' => $right], 'invalid_credentials', 'Further password verification attempts will be rejected.');
        if (isset($answer['refused'])) {
            if (($answer['should_logout_user'] ?? false) === true) {
                $this->sessions->end($user['id'], null, 'global');
            }
            throw $answer['refused'];
        }
    }

    private function pkce(): array
    {
        $flow = $this->links->useAuthCode($this->text('auth_code'), $this->text('code_verifier'));
        $user = $flow['user_id'] === null ? null : $this->users->find($flow['user_id']);
        if ($user === null) {
            throw new Fail(404, 'flow_state_not_found', 'invalid flow state, no valid flow state found');
        }
        $data = Json::arrays($flow['data']);
        $answer = $this->start($user, $data['method'] ?? 'otp', $data['provider'] ?? null, $data['until'] ?? null);

        return $answer + array_intersect_key($data, array_flip(['provider_token', 'provider_refresh_token']));
    }

    private function idToken(): array
    {
        $name = $this->text('provider');
        $found = $this->providers()->fromToken($name, $this->text('id_token'), $this->text('nonce') ?: null);

        return $this->start($this->external($name, $found, null), 'oauth', $name);
    }

    private function wallet(): array
    {
        $found = (new Wallet($this->project, $this->settings))->read($this->text('chain'), is_string($this->body['message'] ?? null) ? $this->body['message'] : '', $this->text('signature'));
        foreach ($found['others'] as $other) {
            if ((new Own($this->project))->one('auth.identities', ['provider' => 'web3', 'provider_id' => $other]) !== null) {
                $found['id'] = $found['data']['sub'] = $other;
            }
        }

        return $this->start($this->external('web3', $found, null), 'web3', 'web3');
    }

    // ------------------------------------------------------------------ mails

    private function otp(): Reply
    {
        if ($this->text('phone') !== '') {
            return $this->otpByPhone();
        }
        if (! $this->settings->on('EXTERNAL_EMAIL_ENABLED')) {
            throw new Fail(400, 'email_provider_disabled', 'Email logins are disabled');
        }
        $email = Users::email($this->body['email'] ?? null);
        $this->links->mayMail('otp', $email);
        [$to, $flow] = [$this->redirectTo(), $this->flow()];
        $data = $this->metadata();
        $user = $this->joinsOrIsThere('email', $email, $this->users->byEmail($email), function (string $email) use ($data) {
            $id = Uuid::v4();

            return [['id' => $id, 'email' => $email, 'raw_user_meta_data' => $data], [Users::emailIdentity($id, $email)]];
        });
        $this->links->later(function () use ($user, $email, $to, $flow) {
            if (Users::isBanned($user)) {
                return;
            }
            $this->links->send($user, $user['email_confirmed_at'] === null ? 'signup_otp' : 'magiclink', $email, $to, $flow);
            $this->users->update($user['id'], [$user['email_confirmed_at'] === null ? 'confirmation_sent_at' : 'recovery_sent_at' => Time::now()]);
        });

        return Reply::json(new \stdClass);
    }

    private function otpByPhone(): Reply
    {
        $this->needPhones();
        $phone = Users::phone($this->body['phone']);
        $channel = Texts::channel($this->body['channel'] ?? null);
        $this->links->texts->may($phone);
        $data = $this->metadata();
        $user = $this->joinsOrIsThere('phone', $phone, $this->users->byPhone($phone), function (string $phone) use ($data) {
            $id = Uuid::v4();

            return [['id' => $id, 'phone' => $phone, 'raw_user_meta_data' => $data], [Users::phoneIdentity($id, $phone)]];
        });
        if (Users::isBanned($user)) {
            return Reply::json(new \stdClass);
        }
        $new = $user['phone_confirmed_at'] === null;
        $message = $this->links->text($user, $new ? 'sms_otp' : 'sms', $phone, $channel);
        $this->users->update($user['id'], [$new ? 'confirmation_sent_at' : 'recovery_sent_at' => Time::now()]);

        return Reply::json($message === '' ? new \stdClass : ['message_id' => $message]);
    }

    /** Who asks for a code: somebody new gets an account, and somebody who has one waits as long */
    private function joinsOrIsThere(string $by, string $to, ?array $there, callable $build): array
    {
        $may = ($this->body['create_user'] ?? true) !== false;
        if ($there === null) {
            $may || throw new Fail(422, 'otp_disabled', 'Signups not allowed for otp');
            $this->mayJoin();

            return $this->joins($by, ...$build($to));
        }
        // Where nobody new may come, the answer itself says who is here, as on Supabase
        if ($may && ! $this->settings->on('DISABLE_SIGNUP')) {
            $this->users->rehearse($to, $build, fn (array $user) => $this->audit('user_signedup', $user, ['provider' => $by]), fn () => null, false);
        }

        return $there;
    }

    private function recover(): Reply
    {
        $email = Users::email($this->body['email'] ?? null);
        $this->links->mayMail('recovery', $email);
        [$to, $flow] = [$this->redirectTo(), $this->flow()];
        $this->links->later(function () use ($email, $to, $flow) {
            $user = $this->users->byEmail($email);
            if ($user !== null) {
                $this->links->send($user, 'recovery', $email, $to, $flow);
                $this->users->update($user['id'], ['recovery_sent_at' => Time::now()]);
                $this->audit('user_recovery_requested', $user);
            }
        });

        return Reply::json(new \stdClass);
    }

    private function resend(): Reply
    {
        $type = $this->text('type');
        if (Links::isForPhone($type)) {
            $this->needPhones();
            $phone = Users::phone($this->body['phone'] ?? null);
            $this->links->texts->may($phone);
            $this->links->later(function () use ($type, $phone) {
                $user = $type === 'sms' ? $this->users->byPhone($phone) : (new Own($this->project))->one('auth.users', ['new_phone' => $phone]);
                if ($user !== null && ! Users::isBanned($user) && ($type === 'phone_change' || $user['phone_confirmed_at'] === null)) {
                    $this->links->text($user, $type, $phone);
                }
            });

            return Reply::json(new \stdClass);
        }
        if (! in_array($type, ['signup', 'email_change'], true)) {
            throw new Fail(400, 'validation_failed', 'Missing one of these types: signup, email_change, sms, phone_change');
        }
        $email = Users::email($this->body['email'] ?? null);
        $this->links->mayMail("resend {$type}", $email);
        [$to, $flow] = [$this->redirectTo(), $this->flow()];
        $this->links->later(function () use ($type, $email, $to, $flow) {
            $user = $this->users->byEmail($email) ?? ($type === 'signup' ? null : (new Own($this->project))->one('auth.users', ['new_email' => $email]));
            if ($user !== null && $type === 'signup' && $user['email_confirmed_at'] === null) {
                $this->links->send($user, 'signup', $email, $to, $flow);
            } elseif ($user !== null && $type === 'email_change' && ($user['new_email'] ?? '') !== '') {
                $this->links->sendChange($user, $to, $flow);
            }
        });

        return Reply::json(new \stdClass);
    }

    // ------------------------------------------------------------------ links and codes that come back

    /** What a used link means for the user. @return ?array the user, or null when a second mail must be answered first */
    private function accept(array $row): ?array
    {
        $user = $this->users->find($row['user_id']) ?? throw Links::expired();
        if (Users::isBanned($user)) {
            throw new Fail(403, 'user_banned', 'User is banned');
        }
        $now = Time::now();
        if (in_array($row['kind'], ['sms', 'sms_otp', 'phone_change'], true)) {
            return $this->acceptPhone($user, $row);
        }
        if (str_starts_with($row['kind'], 'email_change')) {
            $other = $row['kind'] === 'email_change_new' ? 'email_change_current' : 'email_change_new';
            if ($this->links->left($user['id'], $other)) {
                return null;
            }
            $new = (string) $user['new_email'];
            if ($new === '' || $this->users->byEmail($new) !== null) {
                throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
            }

            $changed = $this->project->db->transaction(function () use ($user, $new, $now) {
                $own = new Own($this->project);
                $identity = $own->one('auth.identities', ['user_id' => $user['id'], 'provider' => 'email']);
                if ($identity === null) {
                    $this->users->addIdentity($user['id'], Users::emailIdentity($user['id'], $new, true));
                } else {
                    $own->update('auth.identities', ['id' => $identity['id']], ['email' => $new, 'identity_data' => Users::merge($identity['identity_data'], ['email' => $new, 'email_verified' => true]), 'updated_at' => $now]);
                }

                return $this->users->update($user['id'], ['email' => $new, 'new_email' => null, 'email_confirmed_at' => $now, 'is_anonymous' => false,
                    'raw_app_meta_data' => $this->withProvider($user, 'email')]);
            });
            $this->links->tell($changed, 'EMAIL_CHANGED', ['OldEmail' => $user['email'] ?? ''], $user['email'] ?? '');

            return $changed;
        }
        if ($user['email_confirmed_at'] === null) {
            if ($row['kind'] === 'signup_otp') {
                $user = $this->takeOver($user);
            }
            (new Own($this->project))->update('auth.identities', ['user_id' => $user['id'], 'provider' => 'email'], ['identity_data' => Json::encode(Users::emailIdentity($user['id'], (string) $user['email'], true)['data']), 'updated_at' => $now]);
            $user = $this->users->update($user['id'], ['email_confirmed_at' => $now, 'raw_user_meta_data' => Users::merge($user['raw_user_meta_data'], ['email_verified' => true])]);
        }

        return $user;
    }

    /**
     * Whoever asked for a code instead of a password has the address or the phone. A password from before that
     * may be of somebody who signed up with what is not theirs, to wait for its owner.
     */
    private function takeOver(array $user): array
    {
        if (($user['encrypted_password'] ?? '') === '') {
            return $user;
        }
        $this->sessions->end($user['id'], null, 'global');

        return $this->users->update($user['id'], ['encrypted_password' => null]);
    }

    /** What a right code from a phone means for the user */
    private function acceptPhone(array $user, array $row): array
    {
        $now = Time::now();
        $phone = $row['relates_to'];
        if ($phone !== ($row['kind'] === 'phone_change' ? $user['new_phone'] : $user['phone'])) {
            // Another number since the code was sent
            throw Links::expired();
        }
        if ($row['kind'] === 'phone_change') {
            if ($this->users->byPhone($phone) !== null) {
                throw new Fail(422, 'phone_exists', 'A user with this phone number has already been registered');
            }
            $changed = $this->setPhone($user, $phone);
            $this->links->tell($changed, 'PHONE_CHANGED', ['OldPhone' => $user['phone'] ?? '', 'Phone' => $phone]);

            return $changed;
        }
        if ($user['phone_confirmed_at'] !== null) {
            return $user;
        }
        if ($row['kind'] === 'sms_otp') {
            $user = $this->takeOver($user);
        }
        $this->users->keepIdentity($user['id'], Users::phoneIdentity($user['id'], $phone, true));

        return $this->users->update($user['id'], ['phone_confirmed_at' => $now, 'raw_user_meta_data' => Users::merge($user['raw_user_meta_data'], ['phone_verified' => true])]);
    }

    private function setPhone(array $user, string $phone): array
    {
        return $this->project->db->transaction(function () use ($user, $phone) {
            $this->users->keepIdentity($user['id'], Users::phoneIdentity($user['id'], $phone, true));

            return $this->users->update($user['id'], ['phone' => $phone, 'new_phone' => null, 'phone_confirmed_at' => Time::now(), 'is_anonymous' => false, 'raw_app_meta_data' => $this->withProvider($user, 'phone')]);
        });
    }

    private function withProvider(array $user, string $provider): string
    {
        $app = Users::plain(Json::decode($user['raw_app_meta_data']));
        $app['provider'] ??= $provider;
        $app['providers'] = array_values(array_unique([...($app['providers'] ?? []), $provider]));

        return Json::encode((object) $app);
    }

    private const HALF = 'Confirmation link accepted. Please proceed to confirm link sent to the other email';

    private function verify(): Reply
    {
        $type = $this->text('type');
        if ($this->text('token_hash') !== '') {
            $row = $this->links->useHash($type, $this->text('token_hash'));
        } else {
            $byPhone = Links::isForPhone($type);
            if ($byPhone) {
                $this->needPhones();
            } elseif ($this->text('phone') !== '') {
                throw new Fail(400, 'validation_failed', 'A code that went to a phone has the type sms or phone_change');
            }
            $row = $this->links->useCode($type, $byPhone ? Users::phone($this->body['phone'] ?? null) : Users::email($this->body['email'] ?? null), $this->text('token'));
        }
        $user = $this->accept($row);
        if ($user === null) {
            return Reply::json(['msg' => self::HALF, 'code' => 200]);
        }

        return Reply::json($this->start($user, $row['kind'] === 'recovery' ? 'recovery' : 'otp'), 200, ['cache-control' => 'no-store']);
    }

    private static function add(string $url, array $params, string $sign): string
    {
        [$plain, $fragment] = array_pad(explode('#', $url, 2), 2, '');
        if ($sign === '#') {
            return $plain.'#'.($fragment === '' ? '' : $fragment.'&').http_build_query($params);
        }

        return $plain.(str_contains($plain, '?') ? '&' : '?').http_build_query($params).($fragment === '' ? '' : "#{$fragment}");
    }

    private function sendBack(string $to, Fail $fail, bool $code): Reply
    {
        $params = ['error' => $fail->status >= 500 ? 'server_error' : 'access_denied', 'error_code' => $fail->errorCode, 'error_description' => $fail->getMessage()];

        // Both places, because apps look in one or the other
        return Reply::redirect(self::add($code ? self::add($to, $params, '?') : $to, $params, '#'));
    }

    private function followLink(): Reply
    {
        $token = $this->request->param('token') ?? $this->request->param('token_hash') ?? '';
        $type = $this->request->param('type') ?? '';
        $to = $this->settings->redirect($this->request->param('redirect_to'));
        $code = str_starts_with($token, 'pkce_');
        try {
            $row = $this->links->useHash($type, $token);
            $user = $this->accept($row);
            if ($user === null) {
                return Reply::redirect(self::add($to, ['message' => self::HALF], '#'));
            }
            if ($row['flow_id'] !== null) {
                $back = $this->links->authCode($row['flow_id'], $user['id'], ['method' => $row['kind'] === 'recovery' ? 'recovery' : 'otp']);
                if ($back === null) {
                    throw Links::expired();
                }

                return Reply::redirect(self::add($to, ['code' => $back], '?'));
            }
            $session = $this->start($user, $row['kind'] === 'recovery' ? 'recovery' : 'otp');

            return Reply::redirect(self::add($to, array_intersect_key($session, array_flip(['access_token', 'expires_at', 'expires_in', 'refresh_token', 'token_type'])) + ['type' => $type], '#'));
        } catch (Fail $fail) {
            return $this->sendBack($to, $fail, $code);
        }
    }

    // ------------------------------------------------------------------ other accounts

    private function callbackUrl(): string
    {
        return $this->settings->issuer().'/callback';
    }

    private function authorize(?string $linkTo = null): Reply
    {
        $query = [];
        foreach ($this->request->pairs() as [$name, $value]) {
            $query[$name] = $value;
        }
        $name = $query['provider'] ?? '';
        $state = Sessions::random(40);
        [$url, $verifier] = $this->providers()->start($name, $state, $this->callbackUrl(), $query);
        $this->body = array_intersect_key($query, array_flip(['code_challenge', 'code_challenge_method']));
        $more = ['state' => hash('sha256', $state), 'provider' => $name, 'provider_verifier' => $verifier, 'redirect_to' => $this->settings->redirect($query['redirect_to'] ?? null), 'data' => Json::encode((object) array_filter(['link_to' => $linkTo]))];
        $this->flow($more) ?? $this->links->flow($more);
        if (($query['skip_http_redirect'] ?? '') === 'true') {
            return Reply::json(['url' => $url]);
        }

        return Reply::redirect($url, 302);
    }

    private function callback(): Reply
    {
        $given = [];
        foreach ([...$this->request->pairs(), ...($this->request->method === 'POST' ? (new Request('POST', '', $this->request->body()))->pairs() : [])] as [$name, $value]) {
            $given[$name] = $value;
        }
        $own = new Own($this->project);
        $flow = ($given['state'] ?? '') === '' ? null : $own->one('auth.flow_state', ['state' => hash('sha256', $given['state'])]);
        if ($flow === null || Time::unix($flow['expires_at']) < time() || $own->update('auth.flow_state', ['id' => $flow['id'], 'state' => $flow['state']], ['state' => null]) !== 1) {
            return $this->sendBack($this->settings->siteUrl(), new Fail(400, 'bad_oauth_state', 'OAuth state parameter is missing, unknown or was used already'), false);
        }
        $to = $flow['redirect_to'] ?? $this->settings->siteUrl();
        $code = $flow['code_challenge'] !== null;
        try {
            if (isset($given['error'])) {
                throw new Fail(400, 'provider_error', mb_substr((string) ($given['error_description'] ?? $given['error']), 0, 300));
            }
            $name = $flow['provider'];
            $found = $this->providers()->finish($name, (string) ($given['code'] ?? ''), (string) $flow['provider_verifier'], $this->callbackUrl(), $given);
            $user = $this->external($name, $found, Json::arrays($flow['data'])['link_to'] ?? null);
            $tokens = array_filter(['provider_token' => $found['token'], 'provider_refresh_token' => $found['refresh']]);
            if ($code) {
                return Reply::redirect(self::add($to, ['code' => $this->links->authCode($flow['id'], $user['id'], ['method' => 'oauth', 'provider' => $name] + $tokens)], '?'));
            }
            $own->delete('auth.flow_state', ['id' => $flow['id']]);
            $session = $this->start($user, 'oauth', $name);

            return Reply::redirect(self::add($to, array_intersect_key($session, array_flip(['access_token', 'expires_at', 'expires_in', 'refresh_token', 'token_type'])) + $tokens, '#'));
        } catch (Fail $fail) {
            return $this->sendBack($to, $fail, $code);
        }
    }

    /** The user an account somewhere else belongs to. One is made when there is none. */
    private function external(string $provider, array $found, ?string $linkTo): array
    {
        $own = new Own($this->project);
        $data = $found['data'];
        $now = Time::now();
        $identity = $own->one('auth.identities', ['provider' => $provider, 'provider_id' => $found['id']]);
        if ($identity !== null) {
            if ($linkTo !== null && $identity['user_id'] !== $linkTo) {
                throw new Fail(422, 'identity_already_exists', 'Identity is already linked to another user');
            }
            $own->update('auth.identities', ['id' => $identity['id']], ['identity_data' => Json::encode((object) $data), 'last_sign_in_at' => $now, 'updated_at' => $now]);
            $user = $this->users->find($identity['user_id']);

            return $this->users->update($user['id'], ['raw_user_meta_data' => Users::merge($user['raw_user_meta_data'], $data)]);
        }
        $row = ['provider' => $provider, 'id' => $found['id'], 'data' => $data];
        if ($linkTo !== null) {
            $user = $this->users->find($linkTo) ?? throw new Fail(404, 'user_not_found', 'User not found');

            return $this->link($user, $row, false);
        }
        $email = $data['email'] ?? null;
        if ($email === null && ! $found['emailOptional']) {
            throw new Fail(500, 'unexpected_failure', 'Error getting user email from external provider');
        }
        $verified = ($data['email_verified'] ?? false) === true;
        $user = $email === null ? null : $this->users->byEmail($email);
        if ($user !== null) {
            // Only a provider that checked the address may open an account that is already there
            if (! $verified) {
                throw new Fail(422, 'provider_email_needs_verification', 'An account with this email address already exists. Sign in to it first, or verify the address with the provider.');
            }

            return $this->link($user, $row, true);
        }
        $this->mayJoin();
        $user = $this->users->create(['email' => $email, 'email_confirmed_at' => $email !== null && $verified ? $now : null, 'raw_user_meta_data' => $data], [$row]);
        $this->audit('user_signedup', $user, ['provider' => $provider]);
        if ($email !== null && ! $verified) {
            $this->links->mail($user, 'signup', $email);
            throw new Fail(422, 'provider_email_needs_verification', 'Unverified email with '.$provider.'. A confirmation email has been sent to your '.$provider.' email');
        }

        return $user;
    }

    // ------------------------------------------------------------------ the account that a company gives

    private function companies(): Sso
    {
        $sso = new Sso($this->project, $this->settings);
        $sso->need();

        return $sso;
    }

    /** Sends somebody to sign in at their company */
    private function toCompany(): Reply
    {
        $sso = $this->companies();
        $provider = match (true) {
            $this->text('provider_id') !== '' => $sso->find($this->text('provider_id')),
            $this->text('domain') !== '' => $sso->forDomain($this->text('domain')),
            default => throw new Fail(400, 'validation_failed', 'A provider_id or domain needs to be provided'),
        };
        $state = Sessions::random(40);
        [$id, $url] = $sso->ask($provider, $state);
        $more = ['state' => hash('sha256', $state), 'provider' => "sso:{$provider['id']}", 'provider_verifier' => $id, 'redirect_to' => $this->settings->redirect($this->text('redirect_to') ?: $this->redirectTo())];
        $this->flow($more) ?? $this->links->flow($more);
        $this->links->later(fn () => $sso->refresh($provider));

        return ($this->body['skip_http_redirect'] ?? false) === true ? Reply::json(['url' => $url]) : Reply::redirect($url);
    }

    /** Somebody comes back from their company, with a letter that says who they are */
    private function fromCompany(): Reply
    {
        $sso = $this->companies();
        $given = [];
        foreach ((new Request('POST', '', $this->request->body()))->pairs() as [$name, $value]) {
            $given[$name] = $value;
        }
        $state = $given['RelayState'] ?? '';
        $own = new Own($this->project);
        $flow = $state === '' ? null : $own->one('auth.flow_state', ['state' => hash('sha256', $state)]);
        if ($flow !== null && (! str_starts_with($flow['provider'], 'sso:') || Time::unix($flow['expires_at']) < time() || $own->update('auth.flow_state', ['id' => $flow['id'], 'state' => $flow['state']], ['state' => null]) !== 1)) {
            $flow = null;
        }
        // An identity provider can begin by itself, and may then say where in the app to go
        $to = $flow['redirect_to'] ?? $this->settings->redirect($state);
        $code = ($flow['code_challenge'] ?? null) !== null;
        try {
            $found = $sso->answered($given['SAMLResponse'] ?? '', $flow);
            $user = $this->colleague($found);
            $about = ['method' => 'sso/saml', 'provider' => $found['provider']['id']] + ($found['until'] === null ? [] : ['until' => $found['until']]);
            if ($code) {
                return Reply::redirect(self::add($to, ['code' => $this->links->authCode($flow['id'], $user['id'], $about)], '?'));
            }
            if ($flow !== null) {
                $own->delete('auth.flow_state', ['id' => $flow['id']]);
            }
            $session = $this->start($user, $about['method'], $about['provider'], $found['until']);

            return Reply::redirect(self::add($to, array_intersect_key($session, array_flip(['access_token', 'expires_at', 'expires_in', 'refresh_token', 'token_type'])), '#'));
        } catch (Fail $fail) {
            return $this->sendBack($to, $fail, $code);
        }
    }

    /** The account of somebody whose company signed them in. It is never one that signs in in another way, even with the same address. */
    private function colleague(array $found): array
    {
        $provider = "sso:{$found['provider']['id']}";
        $data = $found['data'];
        $own = new Own($this->project);
        $identity = $own->one('auth.identities', ['provider' => $provider, 'provider_id' => $found['id']]);
        if ($identity !== null) {
            $user = $this->users->find($identity['user_id']);
            if ($user['deleted_at'] !== null) {
                throw new Fail(403, 'user_banned', 'User is banned');
            }
            $own->update('auth.identities', ['id' => $identity['id']], ['identity_data' => Json::encode((object) $data), 'email' => $data['email'], 'last_sign_in_at' => Time::now(), 'updated_at' => Time::now()]);
            try {
                return $this->users->update($user['id'], ['email' => $data['email'], 'raw_user_meta_data' => Users::merge($user['raw_user_meta_data'], $data)]);
            } catch (\Socket\Core\Db\DbError $error) {
                throw $error->sqlstate === '23505' ? new Fail(422, 'email_exists', 'Another account has this email address') : $error;
            }
        }
        $this->mayJoin();
        $user = $this->users->create(['email' => $data['email'], 'email_confirmed_at' => Time::now(), 'is_sso_user' => true, 'raw_user_meta_data' => $data], [['provider' => $provider, 'id' => $found['id'], 'data' => $data]]);
        $this->audit('user_signedup', $user, ['provider' => $provider]);

        return $user;
    }

    private function link(array $user, array $row, bool $byMail): array
    {
        return $this->project->db->transaction(function () use ($user, $row, $byMail) {
            $set = ['raw_app_meta_data' => $this->withProvider($user, $row['provider']), 'raw_user_meta_data' => Users::merge($user['raw_user_meta_data'], $row['data']), 'is_anonymous' => false];
            if ($byMail && $user['email_confirmed_at'] === null) {
                // Somebody may have signed up with an address that is not theirs. Its owner is here now,
                // so the password and the sessions of whoever that was are gone.
                $set += ['email_confirmed_at' => Time::now(), 'encrypted_password' => null];
                (new Own($this->project))->delete('auth.identities', ['user_id' => $user['id'], 'provider' => 'email']);
                $this->sessions->end($user['id'], null, 'global');
            }
            $this->users->addIdentity($user['id'], $row);
            $user = $this->users->update($user['id'], $set);
            $this->links->tell($user, 'IDENTITY_LINKED', ['Provider' => $row['provider']]);

            return $user;
        });
    }

    private function linkIdentity(): Reply
    {
        [$user] = $this->signedIn();
        if (! $this->settings->on('SECURITY_MANUAL_LINKING_ENABLED')) {
            throw new Fail(404, 'manual_linking_disabled', 'Manual linking is disabled');
        }

        return $this->authorize($user['id']);
    }

    private function unlinkIdentity(string $id): Reply
    {
        [$user] = $this->signedIn();
        if (! $this->settings->on('SECURITY_MANUAL_LINKING_ENABLED')) {
            throw new Fail(404, 'manual_linking_disabled', 'Manual linking is disabled');
        }
        $identities = $this->users->identities($user['id']);
        if (count($identities) < 2) {
            throw new Fail(422, 'single_identity_not_deletable', 'User must have at least 1 identity after unlinking');
        }
        foreach ($identities as $identity) {
            if ($identity['id'] === $id) {
                (new Own($this->project))->delete('auth.identities', ['id' => $id]);
                $left = array_values(array_unique(array_column(array_filter($identities, fn ($other) => $other['id'] !== $id), 'provider')));
                $this->users->update($user['id'], ['raw_app_meta_data' => Users::merge($user['raw_app_meta_data'], ['provider' => $left[0], 'providers' => $left])] + ($identity['provider'] === 'phone' ? ['phone' => null, 'phone_confirmed_at' => null] : []));
                $this->links->tell($user, 'IDENTITY_UNLINKED', ['Provider' => $identity['provider']]);

                return Reply::json(new \stdClass);
            }
        }
        throw new Fail(422, 'identity_not_found', "Identity doesn't exist");
    }

    // ------------------------------------------------------------------ the signed-in user

    private function reauthenticate(): Reply
    {
        [$user] = $this->signedIn();
        if (($user['email'] ?? '') !== '') {
            $this->links->mail($user, 'reauthentication', $user['email']);
        } elseif (($user['phone'] ?? '') !== '' && $user['phone_confirmed_at'] !== null) {
            $this->links->texts->may($user['phone']);
            $this->links->text($user, 'reauthentication', $user['phone']);
        } else {
            throw new Fail(400, 'validation_failed', 'Reauthentication requires the user to have an email or a phone number');
        }
        $this->users->update($user['id'], ['reauthentication_sent_at' => Time::now()]);

        return Reply::json(new \stdClass);
    }

    private function updateUser(): Reply
    {
        [$user, $claims] = $this->signedIn();
        $set = [];
        $password = $this->body['password'] ?? null;
        $email = $this->text('email') === '' ? null : Users::email($this->body['email']);
        if ($email === ($user['email'] ?? '')) {
            $email = null;
        }
        $phone = $this->text('phone') === '' ? null : Users::phone($this->body['phone']);
        if ($phone === ($user['phone'] ?? '')) {
            $phone = null;
        }
        if ((bool) $user['is_sso_user'] && ($password !== null || $email !== null || $phone !== null)) {
            throw new Fail(422, 'user_sso_managed', 'Updating email, phone, password of a SSO account only possible via SSO');
        }
        if (($password !== null || $email !== null || $phone !== null) && ($claims['aal'] ?? '') !== 'aal2' && array_filter($this->users->factors($user['id']), fn ($factor) => $factor['status'] === 'verified') !== []) {
            throw new Fail(401, 'insufficient_aal', 'AAL2 session is required to update email, phone or password when MFA is enabled.');
        }
        if ($password !== null) {
            $password = $this->users->checkPassword($password);
            if ((bool) $user['is_anonymous'] && ($user['email'] ?? '') === '' && $email === null && $phone === null) {
                throw new Fail(422, 'validation_failed', 'Updating password of an anonymous user without an email or phone is not allowed');
            }
            $has = ($user['encrypted_password'] ?? '') !== '';
            if ($has && password_verify($password, $user['encrypted_password'])) {
                throw new Fail(422, 'same_password', 'New password should be different from the old password.');
            }
            if ($this->settings->on('SECURITY_UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION')) {
                $session = $this->sessions->find((string) ($claims['session_id'] ?? ''));
                $old = $session === null || Time::unix($session['created_at']) < time() - 86_400;
                if ($old && ! $this->links->checkNonce($user, $this->text('nonce'))) {
                    throw new Fail(400, $this->text('nonce') === '' ? 'reauthentication_needed' : 'reauthentication_not_valid', $this->text('nonce') === '' ? 'Password update requires reauthentication' : 'Nonce has expired or is invalid');
                }
            }
            $set['encrypted_password'] = Users::hash($password);
        }
        if (isset($this->body['data'])) {
            $set['raw_user_meta_data'] = Users::merge($user['raw_user_meta_data'], $this->metadata());
        }
        if ($email !== null) {
            if ($this->users->byEmail($email) !== null) {
                throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
            }
            if ($this->settings->on('MAILER_AUTOCONFIRM')) {
                $set += ['email' => $email, 'new_email' => null, 'email_confirmed_at' => Time::now(), 'is_anonymous' => false, 'raw_app_meta_data' => $this->withProvider($user, 'email')];
            } else {
                $set += ['new_email' => $email, 'email_change_sent_at' => Time::now()];
            }
        }
        if ($phone !== null) {
            $this->needPhones();
            $channel = Texts::channel($this->body['channel'] ?? null);
            if ($this->users->byPhone($phone) !== null) {
                throw new Fail(422, 'phone_exists', 'A user with this phone number has already been registered');
            }
            if (! $this->settings->on('SMS_AUTOCONFIRM')) {
                $this->links->texts->may($phone);
                $set += ['new_phone' => $phone, 'phone_change_sent_at' => Time::now()];
            }
        }
        $was = $user;
        if (isset($set['new_email'])) {
            // Counted before anything is saved, so that a refusal changes nothing
            foreach ([...($this->settings->on('MAILER_SECURE_EMAIL_CHANGE_ENABLED') && ($user['email'] ?? '') !== '' ? ['email_change_current' => $user['email']] : []), 'email_change_new' => $email] as $kind => $to) {
                $this->links->mayMail($kind, $to);
            }
        }
        if ($set !== []) {
            $user = $this->users->update($user['id'], $set);
        }
        if ($phone !== null && ! isset($set['new_phone'])) {
            $user = $this->setPhone($user, $phone);
            $this->links->tell($user, 'PHONE_CHANGED', ['OldPhone' => $was['phone'] ?? '', 'Phone' => $phone]);
        }
        if (isset($set['email'])) {
            $own = new Own($this->project);
            $identity = Users::emailIdentity($user['id'], $email, true);
            if ($own->update('auth.identities', ['user_id' => $user['id'], 'provider' => 'email'], ['email' => $email, 'identity_data' => Json::encode($identity['data'])]) === 0) {
                $this->users->addIdentity($user['id'], $identity);
            }
            $this->links->tell($user, 'EMAIL_CHANGED', ['OldEmail' => $was['email'] ?? ''], $was['email'] ?? '');
        } elseif (isset($set['new_email'])) {
            $this->links->sendChange($user, $this->redirectTo(), $this->flow());
        }
        if (isset($set['new_phone'])) {
            $this->links->text($user, 'phone_change', $phone, $channel);
        }
        if ($password !== null) {
            // Whoever knew the old password is signed out
            $this->sessions->endOthers($user['id'], (string) ($claims['session_id'] ?? '') ?: null);
            $this->audit('user_updated_password', $user);
            $this->links->tell($user, 'PASSWORD_CHANGED');
        }

        return $this->answerUser($user);
    }

    private function logout(): Reply
    {
        $scope = $this->request->param('scope') ?? 'global';
        if (! in_array($scope, ['global', 'local', 'others'], true)) {
            throw new Fail(400, 'validation_failed', "Unsupported logout scope \"{$scope}\"");
        }
        [$user, $claims] = $this->signedIn();
        $this->sessions->end($user['id'], (string) ($claims['session_id'] ?? '') ?: null, $scope);
        $this->audit('logout', $user);

        return Reply::none(204);
    }
}
