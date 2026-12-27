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
        try {
            $reply = $this->route($request->method, rtrim($request->path, '/') ?: '/');
        } catch (Fail $fail) {
            $reply = $this->failed($fail);
        }

        return $reply;
    }

    private function failed(Fail $fail): Reply
    {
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
            $path === '/.well-known/jwks.json' => fn () => Reply::json(['keys' => []], 200, ['cache-control' => 'public, max-age=600']),
            $path === '/.well-known/openid-configuration' => fn () => Reply::json(['issuer' => $this->settings->issuer(), 'authorization_endpoint' => $this->settings->issuer().'/authorize', 'token_endpoint' => $this->settings->issuer().'/token', 'userinfo_endpoint' => $this->settings->issuer().'/user', 'jwks_uri' => $this->settings->issuer().'/.well-known/jwks.json']),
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
            "{$method} {$path}" === 'GET /user' => $this->answerUser($this->signedIn()[0]),
            "{$method} {$path}" === 'PUT /user' => $this->updateUser(),
            "{$method} {$path}" === 'GET /reauthenticate' => $this->reauthenticate(),
            "{$method} {$path}" === 'GET /user/identities/authorize' => $this->linkIdentity(),
            $method === 'DELETE' && preg_match('#^/user/identities/([^/]+)$#', $path, $m) === 1 => $this->unlinkIdentity($m[1]),
            $method === 'POST' && $path === '/factors' => $this->mfa(fn (Mfa $mfa, array $user, array $claims) => $mfa->enroll($user, $claims, $this->body)),
            $method === 'POST' && preg_match('#^/factors/([^/]+)/challenge$#', $path, $m) === 1 => $this->mfa(fn (Mfa $mfa, array $user) => $mfa->challenge($user, $m[1], $this->request->ip)),
            $method === 'POST' && preg_match('#^/factors/([^/]+)/verify$#', $path, $m) === 1 => $this->mfa(function (Mfa $mfa, array $user, array $claims) use ($m) {
                $factor = $mfa->verify($user, $m[1], $this->body);
                $this->audit('verification_attempted', $user);

                return $this->sessions->raise($user, (string) ($claims['session_id'] ?? ''), 'totp', $factor['id']);
            }),
            $method === 'DELETE' && preg_match('#^/factors/([^/]+)$#', $path, $m) === 1 => $this->mfa(fn (Mfa $mfa, array $user, array $claims) => $mfa->unenroll($user, $claims, $m[1])),
            str_starts_with($path, '/passkeys') => $this->passkeys($method, rtrim(substr($path, 9), '/')),
            str_starts_with($path, '/oauth/'), str_starts_with($path, '/sso') => throw new Fail(404, 'feature_disabled', 'This way to sign in is not available on this install'),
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

        return ['external' => $external, 'disable_signup' => $this->settings->on('DISABLE_SIGNUP'), 'mailer_autoconfirm' => $this->settings->on('MAILER_AUTOCONFIRM'), 'phone_autoconfirm' => false, 'sms_provider' => '', 'saml_enabled' => false];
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

    private function start(array $user, string $method, ?string $provider = null): array
    {
        $this->audit('login', $user, ['provider' => $provider ?? $method]);

        return $this->sessions->start($user, $method, $this->request->ip, $this->request->header('user-agent'), $provider);
    }

    // ------------------------------------------------------------------ who asks

    /** @return array{0:array,1:array} the user and the claims of the token */
    private function signedIn(): array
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
        if (isset($claims['session_id'])) {
            $session = $this->sessions->find((string) $claims['session_id']);
            if ($session === null || $session['user_id'] !== $user['id']) {
                throw new Fail(403, 'session_not_found', 'Session from session_id claim in JWT does not exist');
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

        return Reply::json($work(new Mfa($this->project, $this->settings, $this->users), $user, $claims));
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
        if ($this->text('phone') !== '') {
            throw new Fail(400, 'phone_provider_disabled', 'Phone signups are disabled');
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
        $there = $this->users->byEmail($email);
        if ($there !== null && ($there['email_confirmed_at'] !== null || $confirmed)) {
            if ($confirmed) {
                throw new Fail(422, 'user_already_exists', 'User already registered');
            }

            // Nobody learns from this answer who already has an account
            return Reply::json($this->pretend($email));
        }
        if ($there === null) {
            $id = Uuid::v4();
            $user = $this->users->create([
                'id' => $id, 'email' => $email, 'encrypted_password' => $hash, 'raw_user_meta_data' => $data + ['sub' => $id, 'email' => $email, 'email_verified' => $confirmed, 'phone_verified' => false],
                'email_confirmed_at' => $confirmed ? Time::now() : null,
            ], [Users::emailIdentity($id, $email, $confirmed)]);
            $this->audit('user_signedup', $user, ['provider' => 'email']);
        } else {
            $user = $there;
        }
        if ($confirmed) {
            return Reply::json($this->start($user, 'password'));
        }
        $user = $this->users->update($user['id'], ['confirmation_sent_at' => Time::now()]);
        $this->links->later(fn () => $this->links->send($user, 'signup', $email, $to, $flow));

        return $this->answerUser($user);
    }

    private function pretend(string $email): array
    {
        $now = Time::zulu(Time::now());

        return ['id' => Uuid::v4(), 'aud' => 'authenticated', 'role' => 'authenticated', 'email' => $email, 'phone' => '', 'confirmation_sent_at' => $now, 'app_metadata' => ['provider' => 'email', 'providers' => ['email']],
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
            throw $wrong;
        }
        if (Users::isBanned($user)) {
            throw new Fail(400, 'user_banned', 'User is banned');
        }
        if ($user['email_confirmed_at'] === null && $user['phone_confirmed_at'] === null && ! $this->settings->on('MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS')) {
            throw new Fail(400, 'email_not_confirmed', 'Email not confirmed');
        }
        $limits->clear('password', $doors[0][0]);
        if (password_needs_rehash($hash, PASSWORD_BCRYPT, ['cost' => 10]) && strlen($password) <= 72 && ! str_starts_with($hash, '$2')) {
            $user = $this->users->update($user['id'], ['encrypted_password' => Users::hash($password)]);
        }

        return $this->start($user, 'password');
    }

    private function pkce(): array
    {
        $flow = $this->links->useAuthCode($this->text('auth_code'), $this->text('code_verifier'));
        $user = $flow['user_id'] === null ? null : $this->users->find($flow['user_id']);
        if ($user === null) {
            throw new Fail(404, 'flow_state_not_found', 'invalid flow state, no valid flow state found');
        }
        $data = Json::arrays($flow['data']);
        $answer = $this->start($user, $data['method'] ?? 'otp', $data['provider'] ?? null);

        return $answer + array_intersect_key($data, array_flip(['provider_token', 'provider_refresh_token']));
    }

    private function idToken(): array
    {
        $name = $this->text('provider');
        $found = $this->providers()->fromToken($name, $this->text('id_token'), $this->text('nonce') ?: null);

        return $this->start($this->external($name, $found, null), 'oauth', $name);
    }

    // ------------------------------------------------------------------ mails

    private function otp(): Reply
    {
        if ($this->text('phone') !== '') {
            throw new Fail(400, 'phone_provider_disabled', 'Unsupported phone provider');
        }
        if (! $this->settings->on('EXTERNAL_EMAIL_ENABLED')) {
            throw new Fail(400, 'email_provider_disabled', 'Email logins are disabled');
        }
        $email = Users::email($this->body['email'] ?? null);
        $this->links->mayMail('otp', $email);
        [$to, $flow] = [$this->redirectTo(), $this->flow()];
        $user = $this->users->byEmail($email);
        if ($user === null) {
            if (($this->body['create_user'] ?? true) === false) {
                throw new Fail(422, 'otp_disabled', 'Signups not allowed for otp');
            }
            $this->mayJoin();
            $id = Uuid::v4();
            $user = $this->users->create(['id' => $id, 'email' => $email, 'raw_user_meta_data' => $this->metadata()], [Users::emailIdentity($id, $email)]);
            $this->audit('user_signedup', $user, ['provider' => 'email']);
        }
        $this->links->later(function () use ($user, $email, $to, $flow) {
            if (Users::isBanned($user)) {
                return;
            }
            $this->links->send($user, $user['email_confirmed_at'] === null ? 'signup' : 'magiclink', $email, $to, $flow);
            $this->users->update($user['id'], [$user['email_confirmed_at'] === null ? 'confirmation_sent_at' : 'recovery_sent_at' => Time::now()]);
        });

        return Reply::json(new \stdClass);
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
        if (! in_array($type, ['signup', 'email_change'], true)) {
            throw new Fail(400, 'validation_failed', 'Missing one of these types: signup, email_change');
        }
        $email = Users::email($this->body['email'] ?? null);
        $this->links->mayMail("resend {$type}", $email);
        [$to, $flow] = [$this->redirectTo(), $this->flow()];
        $this->links->later(function () use ($type, $email, $to, $flow) {
            $user = $this->users->byEmail($email) ?? ($type === 'signup' ? null : (new Own($this->project))->one('auth.users', ['new_email' => $email]));
            if ($user !== null && $type === 'signup' && $user['email_confirmed_at'] === null) {
                $this->links->send($user, 'signup', $email, $to, $flow);
            } elseif ($user !== null && $type === 'email_change' && ($user['new_email'] ?? '') !== '') {
                $this->mailChange($user, $to, $flow, 'send');
            }
        });

        return Reply::json(new \stdClass);
    }

    private function mailChange(array $user, ?string $redirect, ?string $flow, string $how = 'mail'): void
    {
        if ($this->settings->on('MAILER_SECURE_EMAIL_CHANGE_ENABLED') && ($user['email'] ?? '') !== '') {
            $this->links->{$how}($user, 'email_change_current', $user['email'], $redirect, $flow);
        }
        $this->links->{$how}($user, 'email_change_new', $user['new_email'], $redirect, $flow);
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
        if (str_starts_with($row['kind'], 'email_change')) {
            $other = $row['kind'] === 'email_change_new' ? 'email_change_current' : 'email_change_new';
            if ($this->links->left($user['id'], $other)) {
                return null;
            }
            $new = (string) $user['new_email'];
            if ($new === '' || $this->users->byEmail($new) !== null) {
                throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
            }

            return $this->project->db->transaction(function () use ($user, $new, $now) {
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
        }
        if ($user['email_confirmed_at'] === null) {
            (new Own($this->project))->update('auth.identities', ['user_id' => $user['id'], 'provider' => 'email'], ['identity_data' => Json::encode(Users::emailIdentity($user['id'], (string) $user['email'], true)['data']), 'updated_at' => $now]);
            $user = $this->users->update($user['id'], ['email_confirmed_at' => $now, 'raw_user_meta_data' => Users::merge($user['raw_user_meta_data'], ['email_verified' => true])]);
        }

        return $user;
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
            if ($this->text('phone') !== '') {
                throw new Fail(400, 'phone_provider_disabled', 'Unsupported phone provider');
            }
            $row = $this->links->useCode($type, Users::email($this->body['email'] ?? null), $this->text('token'));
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

            return $this->users->update($user['id'], $set);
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
                $this->users->update($user['id'], ['raw_app_meta_data' => Users::merge($user['raw_app_meta_data'], ['provider' => $left[0], 'providers' => $left])]);

                return Reply::json(new \stdClass);
            }
        }
        throw new Fail(422, 'identity_not_found', "Identity doesn't exist");
    }

    // ------------------------------------------------------------------ the signed-in user

    private function reauthenticate(): Reply
    {
        [$user] = $this->signedIn();
        if (($user['email'] ?? '') === '') {
            throw new Fail(400, 'validation_failed', 'Reauthentication requires the user to have an email');
        }
        $this->links->mail($user, 'reauthentication', $user['email']);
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
        if (($password !== null || $email !== null) && ($claims['aal'] ?? '') !== 'aal2' && array_filter($this->users->factors($user['id']), fn ($factor) => $factor['status'] === 'verified') !== []) {
            throw new Fail(401, 'insufficient_aal', 'AAL2 session is required to update email or password when MFA is enabled.');
        }
        if ($password !== null) {
            $password = $this->users->checkPassword($password);
            if ((bool) $user['is_anonymous'] && ($user['email'] ?? '') === '' && $email === null) {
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
        if ($set !== []) {
            $user = $this->users->update($user['id'], $set);
        }
        if (isset($set['email'])) {
            $own = new Own($this->project);
            $identity = Users::emailIdentity($user['id'], $email, true);
            if ($own->update('auth.identities', ['user_id' => $user['id'], 'provider' => 'email'], ['email' => $email, 'identity_data' => Json::encode($identity['data'])]) === 0) {
                $this->users->addIdentity($user['id'], $identity);
            }
        } elseif (isset($set['new_email'])) {
            $this->mailChange($user, $this->redirectTo(), $this->flow());
        }
        if ($password !== null) {
            // Whoever knew the old password is signed out
            $this->sessions->endOthers($user['id'], (string) ($claims['session_id'] ?? '') ?: null);
            $this->audit('user_updated_password', $user);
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
