<?php

namespace App\Dashboard;

use App\Socket\Address;
use App\Socket\Install;
use App\Socket\Projects;
use App\Socket\Sessions;
use Socket\Core\Dashboard\Audit;
use Socket\Core\Dashboard\ProjectApi;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Qr;
use Socket\Core\Support\Seal;

/** What the dashboard asks about the install itself: signing in, the team, and the list of projects. */
final class AccountApi
{
    public const SLUG = 'default-org-slug';

    private array $body = [];

    /** @var list<\Symfony\Component\HttpFoundation\Cookie> */
    public array $cookies = [];

    /** Who signed in with this request */
    public ?string $signedIn = null;

    /** What the activity log calls it, where the address doesn't say @var ?array */
    public ?array $named = null;

    public function __construct(private Install $install, private Projects $projects, private Accounts $accounts, private Sessions $sessions, private Tokens $tokens, private Connections $connections, private Company $company) {}

    private static function allow(string $method, array $methods): void
    {
        if (! in_array($method, $methods, true)) {
            throw new Fail(405, 'method_not_allowed', "Method {$method} Not Allowed");
        }
    }

    private function audit(?string $actor): array
    {
        $time = fn (string $name) => is_string($_GET[$name] ?? null) ? $_GET[$name] : null;

        return (new Audit($this->first()))->list($actor, $time('iso_timestamp_start'), $time('iso_timestamp_end'));
    }

    private function first(): Project
    {
        return $this->projects->find('default');
    }

    /** @return ?Reply null when this is no question of its kind. @param ?Who $who null before signing in */
    public function handle(string $method, string $path, array $body, ?Who $who): ?Reply
    {
        $this->body = $body;
        if ($path === '/self-hosted/sign-in') {
            self::allow($method, ['POST']);

            return $this->signIn();
        }
        if ($path === '/self-hosted/sign-out') {
            self::allow($method, ['POST']);
            $this->cookies[] = $this->sessions->stop();

            return Reply::json(['success' => true]);
        }
        if ($path === '/self-hosted/gateway-check') {
            return Reply::json(['sign_in' => true]);
        }
        if (preg_match('#^'.Company::PATH.'(/.*)?$#D', $path, $m) && ($who !== null || in_array($m[1] ?? '', ['/available', '/start', '/callback'], true))) {
            $reply = in_array($m[1] ?? '', ['/available', '/start', '/callback'], true) ? $this->company->visit($method, substr($m[1], 1)) : $this->company->manage($method, $m[1] ?? '', $body, $who);
            [$this->cookies, $this->signedIn, $this->named] = [$this->company->cookies, $this->company->signedIn, $this->company->named];

            return $reply;
        }
        if (preg_match('#^/platform/organizations/[^/]+/members/invitations/([a-f0-9]{48})$#', $path, $m)) {
            return $this->invitation($method, $m[1], $who);
        }
        if ($who === null) {
            return ProjectApi::failed('Unauthorized', 401, 'unauthorized');
        }
        if ($path === '/platform/signup-survey/me') {
            return Reply::json(['completed' => true, 'is_pre_launch_exempt_candidate' => false]);
        }
        if ($method === 'DELETE' && preg_match('#^/platform/profile/access-tokens/(\d+)$#D', $path, $m)) {
            return $this->tokens->delete($who, $m[1]) ? Reply::json(['success' => true]) : throw new Fail(404, 'not_found', 'Unknown token');
        }
        if ($path === '/platform/infrastructure/server-resources') {
            $project = $this->projects->find((string) ($_GET['ref'] ?? 'default')) ?? throw new Fail(404, 'not_found', 'Project not found');

            return Reply::json((new HostInfo)->describe($project));
        }
        if (preg_match('#^/platform/organizations/([^/]+)(/.*)?$#', $path, $m)) {
            return $this->organization($method, $m[2] ?? '', $who);
        }

        return match ("{$method} {$path}") {
            'GET /self-hosted/me' => Reply::json($this->me($who)),
            'POST /self-hosted/password' => $this->password($who),
            'GET /self-hosted/two-step', 'POST /self-hosted/two-step', 'DELETE /self-hosted/two-step' => $this->twoStep($method, $who),
            'GET /self-hosted/oauth/authorize', 'POST /self-hosted/oauth/authorize' => $this->connections->ask($method, $body, $who),
            'GET /self-hosted/oauth/connections' => Reply::json($this->connections->list(), 200, ['cache-control' => 'no-store']),
            'DELETE /self-hosted/oauth/connections' => $this->connections->end((string) ($_GET['id'] ?? '')) ? Reply::json(['id' => (int) $_GET['id']]) : throw new Fail(404, 'not_found', 'No such connection'),
            'GET /self-hosted/updates' => Reply::json(app(\App\Socket\Updater::class)->status($who->role === Who::OWNER, ($_GET['refresh'] ?? '') === 'true'), 200, ['cache-control' => 'no-store']),
            'POST /self-hosted/updates' => Reply::json(app(\App\Socket\Updater::class)->start(is_string($body['version'] ?? null) ? $body['version'] : ''), 202),
            'GET /self-hosted/cron' => Reply::json(['command' => \App\Http\Controllers\CronController::command($this->install), 'address' => \App\Http\Controllers\CronController::address($this->install), 'ranAt' => ($ran = @filemtime($this->first()->path('jobs.cron'))) === false ? null : gmdate('Y-m-d\TH:i:s\Z', $ran)], 200, ['cache-control' => 'no-store']),
            'GET /self-hosted/server-location' => Reply::json(['location' => null, 'source' => 'none']),
            'GET /self-hosted/servers' => Reply::json(['servers' => []]),
            'GET /platform/profile' => Reply::json($this->profile($who)),
            'PATCH /platform/profile' => $this->saveProfile($who),
            'GET /platform/profile/permissions' => Reply::json([['organization_id' => 1, 'organization_slug' => self::SLUG, 'role_id' => $who->role, 'actions' => $who->role === Who::READ_ONLY ? ['%:Read', '%:read', 'read:%', '%:Read:Select'] : ['%'], 'resources' => ['%'], 'condition' => null, 'project_refs' => [], 'restrictive' => false]]),
            'GET /platform/profile/identities' => Reply::json(['identities' => []]),
            'GET /platform/profile/access-tokens' => Reply::json($this->tokens->all($who)),
            'POST /platform/profile/access-tokens' => Reply::json($this->tokens->create($who, $body), 201),
            'GET /platform/profile/access-tokens/projects' => Reply::json(array_values(array_map(fn ($entry) => ['ref' => $entry['ref'], 'name' => $entry['name']], $this->projects->mains()))),
            'GET /platform/notifications' => Reply::json([]),
            'GET /platform/profile/audit' => Reply::json($this->audit($who->id)),
            'PATCH /platform/notifications' => Reply::json(['updated' => true]),
            'POST /platform/telemetry/event' => Reply::json(new \stdClass),
            'GET /platform/issues' => Reply::json(app(\App\Socket\Health::class)->page((string) ($_GET['project'] ?? 'default')), 200, ['cache-control' => 'no-store']),
            'GET /platform/issues/alerts' => Reply::json(app(\App\Socket\Health::class)->shown()),
            'PUT /platform/issues/alerts' => Reply::json(app(\App\Socket\Health::class)->save($body)),
            'POST /platform/issues/alerts/test' => Reply::json(app(\App\Socket\Health::class)->test()),
            'GET /platform/integrations/default-org-slug', 'GET /platform/integrations/github/connections' => Reply::json($path === '/platform/integrations/github/connections' ? ['connections' => []] : []),
            'GET /platform/organizations' => Reply::json([$this->org()]),
            'POST /platform/organizations' => ProjectApi::failed('This edition has one organization. Make another project instead.', 400),
            'GET /platform/projects' => $this->list(),
            'POST /platform/projects' => $this->create($who),
            'GET /get-utc-time' => Reply::json(['utcTime' => gmdate('Y-m-d\TH:i:s.v\Z')]),
            'GET /get-ip-address' => Reply::json(['ipAddress' => Address::ip()]),
            'GET /get-deployment-commit' => Reply::json(['commitSha' => \App\Socket\Package::name(), 'commitTime' => '']),
            'GET /cli-release-version' => Reply::json(['current' => \Socket\Core\Contract\Api::VERSION]),
            'GET /incident-status', 'GET /incident-banner' => Reply::json([]),
            'GET /ai/sql/check-api-key' => Reply::json(['hasKey' => false]),
            default => null,
        };
    }

    // ------------------------------------------------------------------ signing in

    private function signIn(): Reply
    {
        $failed = fn (string $message, int $status, array $more = []) => Reply::json(['message' => $message, 'error' => ['message' => $message]] + $more, $status);
        $project = $this->first();
        $limits = $this->accounts->limits($project);
        $ip = Address::ip();
        $limits->check('dashboard', $ip, 20);
        $text = fn (string $name) => is_string($this->body[$name] ?? null) ? $this->body[$name] : '';
        if ($text('ticket') !== '') {
            $claims = \Socket\Core\Support\Jwt::read($text('ticket'), $this->ticketKey());
            $person = $claims !== null && $claims['exp'] > time() ? ($this->accounts->all()[$claims['who']] ?? null) : null;
            if ($person === null || ($person['totp'] ?? null) === null) {
                return $failed('That took too long. Enter your password again.', 401, ['restart' => true]);
            }
            $limits->check('dashboard-code', $person['id'], 10);
            if ($this->accounts->secondStep($person, $project, $text('code')) === null) {
                $limits->hit('dashboard', $ip, 900);
                $limits->hit('dashboard-code', $person['id'], 900);

                return $failed('That code is not right', 401);
            }
            $limits->clear('dashboard-code', $person['id']);
        } else {
            $name = strtolower($text('username'));
            $limits->check('dashboard-name', $name, 20);
            $person = $this->accounts->check($text('username'), $text('password'));
            if ($person === null) {
                $limits->hit('dashboard', $ip, 900);
                $limits->hit('dashboard-name', $name, 900);

                return $failed('Wrong username or password', 401);
            }
            if (($person['totp'] ?? null) !== null) {
                return Reply::json(['two_step' => true, 'ticket' => \Socket\Core\Support\Jwt::sign(['who' => $person['id'], 'exp' => time() + 300], $this->ticketKey())]);
            }
        }
        $limits->clear('dashboard', $ip);
        $this->cookies[] = $this->sessions->start($person['id']);
        $this->signedIn = $person['id'];
        $this->accounts->change($person['id'], ['last_sign_in_at' => gmdate('c')]);
        if ($person['id'] === 'owner' && Address::seen() !== $this->install->get('url')) {
            // The website moved to another address. Its owner is here, so this is where it is now.
            $this->install->change(fn (array $config) => ['url' => Address::seen()] + $config);
        }

        return Reply::json(['success' => true]);
    }

    private function ticketKey(): string
    {
        return hash_hmac('sha256', 'dashboard second step', (string) $this->install->get('app_key'), true);
    }

    private function me(Who $who): array
    {
        $person = $this->accounts->all()[$who->id];

        return ['id' => $who->id, 'email' => $who->email, 'name' => trim(($person['first_name'] ?? '').' '.($person['last_name'] ?? '')) ?: $who->username, 'username' => $who->username, 'is_server_login' => $who->isServerLogin, 'two_step' => ($person['totp'] ?? null) !== null,
            'organizations' => [['id' => 1, 'slug' => self::SLUG, 'role_id' => $who->role, 'role_name' => Accounts::ROLES[$who->role][0]]]];
    }

    private function password(Who $who): Reply
    {
        $this->accounts->limits($this->first())->check('dashboard-code', $who->id, 10);
        try {
            $this->accounts->setPassword($who->id, $this->body['current_password'] ?? null, $this->body['new_password'] ?? null);
        } catch (Fail $fail) {
            $this->accounts->limits($this->first())->hit('dashboard-code', $who->id, 900);
            throw $fail;
        }
        $this->sessions->stopAll($who->id);
        $this->cookies[] = $this->sessions->start($who->id);

        return Reply::json(['success' => true]);
    }

    private function twoStep(string $method, Who $who): Reply
    {
        $person = $this->accounts->all()[$who->id];
        $project = $this->first();
        if ($method === 'GET') {
            return Reply::json(['enabled' => ($person['totp'] ?? null) !== null, 'enabled_at' => $person['totp_at'] ?? null, 'recovery_codes_left' => count($person['codes'] ?? [])]);
        }
        $limits = $this->accounts->limits($project);
        $limits->check('dashboard-code', $who->id, 10);
        $wrong = function (string $why) use ($limits, $who) {
            $limits->hit('dashboard-code', $who->id, 900);

            return new Fail(403, 'refused', $why);
        };
        if ($method === 'DELETE') {
            if (($person['totp'] ?? null) !== null && $this->accounts->secondStep($person, $project, (string) ($this->body['code'] ?? '')) === null) {
                throw $wrong('That code is not right');
            }
            $this->accounts->change($who->id, ['totp' => null, 'codes' => [], 'totp_pending' => null]);

            return Reply::json(['success' => true]);
        }
        if (($this->body['action'] ?? '') === 'start') {
            if ($person['password'] === null) {
                throw new Fail(400, 'no_password', 'You sign in with your company, which also asks for its own second step');
            }
            if (! password_verify((string) ($this->body['password'] ?? ''), $person['password'])) {
                throw $wrong('The password is wrong');
            }
            $secret = random_bytes(20);
            $this->accounts->change($who->id, ['totp_pending' => Seal::close($project, "totp:{$who->id}", $secret)]);
            $letters = self::base32($secret);
            $label = rawurlencode('Socket:'.$who->username);
            $uri = "otpauth://totp/{$label}?secret={$letters}&issuer=Socket";

            return Reply::json(['secret' => $letters, 'uri' => $uri, 'qr_code' => 'data:image/svg+xml;base64,'.base64_encode(Qr::svg($uri))]);
        }
        if (($this->body['action'] ?? '') === 'confirm') {
            $secret = Seal::open($project, "totp:{$who->id}", (string) ($person['totp_pending'] ?? ''));
            $step = intdiv(time(), 30);
            $code = preg_replace('/\s/', '', (string) ($this->body['code'] ?? ''));
            if ($secret === null || ! in_array($code, [Accounts::code($secret, $step), Accounts::code($secret, $step - 1), Accounts::code($secret, $step + 1)], true)) {
                throw $wrong('That code is not right');
            }
            $codes = array_map(fn () => bin2hex(random_bytes(5)), range(1, 10));
            $this->accounts->change($who->id, ['totp' => $person['totp_pending'], 'totp_pending' => null, 'totp_at' => gmdate('c'), 'totp_last' => $step, 'codes' => array_map(fn ($code) => hash('sha256', $code), $codes)]);

            return Reply::json(['recovery_codes' => array_map(fn ($code) => substr($code, 0, 5).'-'.substr($code, 5), $codes)]);
        }
        throw new Fail(400, 'unknown', 'Unknown action');
    }

    private static function base32(string $bytes): string
    {
        $bits = '';
        foreach (str_split($bytes) as $byte) {
            $bits .= str_pad(decbin(ord($byte)), 8, '0', STR_PAD_LEFT);
        }

        return implode('', array_map(fn ($part) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[bindec(str_pad($part, 5, '0'))], str_split($bits, 5)));
    }

    // ------------------------------------------------------------------ profile and team

    private function profile(Who $who): array
    {
        $person = $this->accounts->all()[$who->id];

        return ['id' => 1, 'primary_email' => $who->email, 'username' => $who->username, 'first_name' => $person['first_name'] ?? '', 'last_name' => $person['last_name'] ?? '', 'gotrue_id' => $who->id, 'is_server_login' => $who->isServerLogin, 'organizations' => [['id' => 1, 'name' => $this->org()['name'], 'slug' => self::SLUG, 'billing_email' => null, 'projects' => []]]];
    }

    private function saveProfile(Who $who): Reply
    {
        $set = [];
        foreach (['first_name', 'last_name'] as $field) {
            if (is_string($this->body[$field] ?? null)) {
                $set[$field] = mb_substr(trim($this->body[$field]), 0, 100);
            }
        }
        if (is_string($this->body['primary_email'] ?? null) && $who->isServerLogin) {
            $email = trim($this->body['primary_email']);
            if ($email !== '' && ! filter_var($email, FILTER_VALIDATE_EMAIL)) {
                throw new Fail(400, 'invalid_email', 'That is not an email address');
            }
            $set['email'] = strtolower($email);
        }
        if (is_string($this->body['username'] ?? null) && $this->body['username'] !== $who->username) {
            $name = trim($this->body['username']);
            if (! preg_match('/^[^\s:]{3,100}$/u', $name)) {
                throw new Fail(400, 'invalid_name', 'A user name has at least 3 letters and no spaces');
            }
            foreach ($this->accounts->all() as $person) {
                if ($person['id'] !== $who->id && (strcasecmp($person['username'], $name) === 0 || strcasecmp($person['email'] ?? '', $name) === 0)) {
                    throw new Fail(409, 'taken', 'Somebody else has this user name');
                }
            }
            $set['username'] = $name;
        }
        $this->accounts->change($who->id, $set);

        return Reply::json($this->profile($this->accounts->find($who->id)));
    }

    public function org(): array
    {
        return ['id' => 1, 'name' => $this->install->get('organization', 'My organization'), 'slug' => self::SLUG, 'billing_email' => null, 'billing_partner' => null, 'is_owner' => true, 'opt_in_tags' => [], 'plan' => ['id' => 'enterprise', 'name' => 'Enterprise'], 'restriction_data' => null, 'restriction_status' => null, 'stripe_customer_id' => null, 'subscription_id' => null, 'usage_billing_enabled' => false, 'organization_requires_mfa' => false, 'organization_missing_address' => false, 'integration_source' => null];
    }

    private function shortOrg(): array
    {
        return ['id' => 1, 'name' => $this->org()['name'], 'slug' => self::SLUG];
    }

    private function organization(string $method, string $path, Who $who): ?Reply
    {
        $admin = function () use ($who) {
            if (! $who->atLeast(Who::ADMINISTRATOR)) {
                throw new Fail(403, 'forbidden', 'Only owners and administrators change this');
            }
        };
        if (preg_match('#^/members/([^/]+)$#', $path, $m) && $method === 'DELETE') {
            $admin();

            return $this->removeMember($m[1], $who);
        }
        if (preg_match('#^/members/([^/]+)/roles/(\d)$#', $path, $m) && in_array($method, ['PUT', 'PATCH', 'POST'], true) || (preg_match('#^/members/([^/]+)$#', $path, $m) && $method === 'PATCH')) {
            $admin();
            $this->setRole($m[1], (int) ($m[2] ?? $this->body['role_id'] ?? 0), $who);

            return Reply::json(new \stdClass);
        }
        if (preg_match('#^/members/invitations/([0-9a-f]{8})$#', $path, $m) && $method === 'DELETE') {
            $admin();
            $this->install->change(function (array $config) use ($m) {
                unset($config['invitations'][$m[1]]);

                return $config;
            });

            return Reply::json(new \stdClass);
        }

        if (preg_match('#^/webhooks(/.*)?$#D', $path, $m)) {
            $admin();

            return app(Webhooks::class)->answer($method, $m[1] ?? '', null, $this->body, $who->email ?: $who->username);
        }

        switch ("{$method} {$path}") {
            case 'GET ':
                return Reply::json($this->org());
            case 'PATCH ':
                $admin();
                $name = trim((string) ($this->body['name'] ?? ''));
                if ($name === '') {
                    throw new Fail(400, 'invalid_name', 'Organization name cannot be empty');
                }
                $this->install->change(fn (array $config) => ['organization' => mb_substr($name, 0, 100)] + $config);
                Webhooks::tell('organization.updated', ['organization' => $this->shortOrg()]);

                return Reply::json($this->org());
            case 'GET /projects':
                return $this->list(true);
            case 'GET /projects/creation-eligibility':
                return Reply::json(['entitled' => true, 'first_project_free' => true, 'allowed_tiers' => ['nano']]);
            case 'GET /billing/subscription':
                return Reply::json(['billing_cycle_anchor' => 0, 'current_period_end' => 0, 'current_period_start' => 0, 'next_invoice_at' => 0, 'usage_billing_enabled' => false, 'plan' => ['id' => 'enterprise', 'name' => 'Enterprise'], 'addons' => [], 'project_addons' => [], 'payment_method_type' => '', 'billing_via_partner' => false, 'billing_partner' => 'fly', 'scheduled_plan_change' => null, 'customer_balance' => 0]);
            case 'GET /members':
                return Reply::json(array_values(array_map(fn ($person) => ['id' => $person['id'], 'is_owner' => $person['role'] === Who::OWNER, 'primary_email' => $person['email'] ?? '', 'username' => $person['username'], 'role_ids' => [$person['role']], 'project_scoped_roles' => [], 'mfa_enabled' => ($person['totp'] ?? null) !== null, 'gotrue_id' => $person['id'], 'created_at' => $person['created_at'] ?? null, 'has_login' => true, 'is_server_login' => $person['id'] === 'owner', 'last_sign_in_at' => $person['last_sign_in_at'] ?? null], $this->accounts->all())));
            case 'GET /members/reached-free-project-limit':
                return Reply::json([]);
            case 'GET /roles':
                return Reply::json(['org_scoped_roles' => array_map(fn ($id, $role) => ['id' => $id, 'name' => $role[0], 'description' => $role[1], 'projects' => []], array_keys(Accounts::ROLES), Accounts::ROLES), 'project_scoped_roles' => []]);
            case 'GET /members/invitations':
                return Reply::json(['invitations' => array_values(array_map(fn ($one) => $this->showInvitation($one, $who), $this->install->get('invitations', [])))]);
            case 'POST /members/invitations':
                $admin();

                return $this->invite($who);
            case 'GET /audit':
                $admin();

                return Reply::json($this->audit(null));
        }

        return null;
    }

    private function showInvitation(array $one, Who $who): array
    {
        return ['id' => $one['id'], 'invited_at' => $one['invited_at'], 'expires_at' => $one['expires_at'], 'invited_email' => $one['email'], 'role_id' => $one['role'], 'role_scoped_projects' => [], 'resets_password' => false,
            // The link is the invitation. Only somebody who could have made it sees it.
            'token' => $who->role <= min($one['role'], Who::ADMINISTRATOR) ? $one['token'] : null];
    }

    private function invite(Who $who): Reply
    {
        $email = strtolower(trim((string) ($this->body['email'] ?? '')));
        $role = (int) ($this->body['role_id'] ?? Who::DEVELOPER);
        if (! filter_var($email, FILTER_VALIDATE_EMAIL)) {
            throw new Fail(400, 'invalid_email', 'That is not an email address');
        }
        if (! isset(Accounts::ROLES[$role]) || $role < $who->role) {
            throw new Fail(403, 'forbidden', 'You cannot give a role above your own');
        }
        foreach ($this->accounts->all() as $person) {
            if (strcasecmp($person['email'] ?? '', $email) === 0) {
                throw new Fail(409, 'taken', 'This person is in the team already');
            }
        }
        $one = ['id' => bin2hex(random_bytes(4)), 'email' => $email, 'role' => $role, 'token' => bin2hex(random_bytes(24)), 'invited_at' => gmdate('c'), 'expires_at' => gmdate('c', time() + 7 * 86_400)];
        $this->install->change(function (array $config) use ($one) {
            $config['invitations'] = array_filter($config['invitations'] ?? [], fn ($old) => $old['email'] !== $one['email']) + [$one['id'] => $one];

            return $config;
        });
        Webhooks::tell('organization.member_invited', Webhooks::member($email, $role));

        return Reply::json($this->showInvitation($one, $who), 201);
    }

    /** The page behind an invitation's link. Nobody is signed in there yet. */
    private function invitation(string $method, string $token, ?Who $who): Reply
    {
        $one = null;
        foreach ($this->install->get('invitations', []) as $invitation) {
            if (hash_equals($invitation['token'], $token)) {
                $one = $invitation;
            }
        }
        if ($one === null || strtotime($one['expires_at']) < time()) {
            return Reply::json(['authorized_user' => false, 'email_match' => false, 'expired_token' => $one !== null, 'invite_id' => 0, 'organization_name' => '', 'sso_mismatch' => false, 'token_does_not_exist' => $one === null, 'message' => 'This invitation is no longer valid'], $method === 'GET' ? 200 : 404);
        }
        if ($method === 'GET') {
            return Reply::json(['authorized_user' => true, 'email_match' => true, 'expired_token' => false, 'invite_id' => 1, 'organization_name' => $this->org()['name'], 'sso_mismatch' => false, 'token_does_not_exist' => false, 'invited_email' => $one['email'], 'role_name' => Accounts::ROLES[$one['role']][0], 'resets_password' => false]);
        }
        self::allow($method, ['POST']);
        Accounts::checkPassword($this->body['password'] ?? null);
        $name = trim((string) ($this->body['username'] ?? '')) ?: $one['email'];
        foreach ($this->accounts->all() as $person) {
            if (strcasecmp($person['username'], $name) === 0) {
                throw new Fail(409, 'taken', 'Somebody else has this user name');
            }
            if (strcasecmp($person['email'] ?? '', $one['email']) === 0) {
                throw new Fail(409, 'taken', 'This person is in the team already');
            }
        }
        $id = 'u'.bin2hex(random_bytes(8));
        $this->install->change(function (array $config) use ($one, $id, $name) {
            unset($config['invitations'][$one['id']]);
            $config['users'][$id] = ['id' => $id, 'username' => $name, 'email' => $one['email'], 'first_name' => mb_substr((string) ($this->body['first_name'] ?? ''), 0, 100), 'last_name' => mb_substr((string) ($this->body['last_name'] ?? ''), 0, 100), 'role' => $one['role'], 'password' => password_hash($this->body['password'], PASSWORD_BCRYPT, ['cost' => 12]), 'totp' => null, 'codes' => [], 'created_at' => gmdate('c')];

            return Company::welcome($config, $one['email']);
        });
        $this->cookies[] = $this->sessions->start($id);
        $this->signedIn = $id;

        return Reply::json(['success' => true], 201);
    }

    private function mayTouch(string $id, Who $who): array
    {
        $person = $this->accounts->all()[$id] ?? throw new Fail(404, 'not_found', 'There is nobody by this name');
        if ($id === 'owner') {
            throw new Fail(400, 'server_login', 'The login of this install itself always stays an owner');
        }
        if ($person['role'] < $who->role) {
            throw new Fail(403, 'forbidden', 'This person has a role above yours');
        }

        return $person;
    }

    private function removeMember(string $id, Who $who): Reply
    {
        $person = $this->mayTouch($id, $who);
        $this->install->change(function (array $config) use ($id, $person) {
            $person = $config['users'][$id] ?? $person;
            unset($config['users'][$id]);

            return Company::block($config, $person);
        });
        $this->sessions->stopAll($id);
        Webhooks::tell('organization.member_removed', Webhooks::member($person['email'] ?? '', $person['role']));

        return Reply::json(new \stdClass);
    }

    private function setRole(string $id, int $role, Who $who): void
    {
        $this->mayTouch($id, $who);
        if (! isset(Accounts::ROLES[$role]) || $role < $who->role) {
            throw new Fail(403, 'forbidden', 'You cannot give a role above your own');
        }
        // In one step with the change, so that the company's door can't be shut in between
        $this->install->change(function (array $config) use ($id, $role) {
            if (isset($config['users'][$id])) {
                if ($config['users'][$id]['password'] === null && ! Company::opens($role, $config['company'] ?? [])) {
                    throw new Fail(409, 'no_password', 'This person signs in with the company and has no password. Let company sign-in open the logins of owners and administrators first, or remove them and invite them again with this role.');
                }
                $config['users'][$id]['role'] = $role;
            }

            return $config;
        });
    }

    // ------------------------------------------------------------------ projects

    private function list(bool $paged = false): Reply
    {
        $url = $this->install->get('url');
        $projects = array_map(fn ($entry) => ['id' => crc32($entry['ref']), 'ref' => $entry['ref'], 'name' => $entry['name'], 'organization_id' => 1, 'cloud_provider' => 'localhost', 'status' => 'ACTIVE_HEALTHY', 'region' => 'local', 'inserted_at' => $entry['created_at'], 'is_branch' => false, 'databases' => [], 'connectionString' => '', 'restUrl' => ($entry['ref'] === 'default' ? $url : "{$url}/projects/{$entry['ref']}").'/rest/v1/'], $this->projects->mains());
        if ($paged || ($_SERVER['HTTP_VERSION'] ?? '') === '2' || isset($_GET['limit'])) {
            return Reply::json(['pagination' => ['count' => count($projects), 'limit' => (int) ($_GET['limit'] ?? 100), 'offset' => (int) ($_GET['offset'] ?? 0)], 'projects' => $projects]);
        }

        return Reply::json($projects);
    }

    private function create(Who $who): Reply
    {
        if (! $who->atLeast(Who::ADMINISTRATOR)) {
            throw new Fail(403, 'forbidden', 'Only owners and administrators of an organization create projects in it');
        }

        return Reply::json((new ProjectApi($this->projects->find($this->makeProject($this->body)), $who))->describe(), 201);
    }

    /** @return string its ID */
    public function makeProject(array $body): string
    {
        $name = trim((string) ($body['name'] ?? ''));
        if ($name === '') {
            throw new Fail(400, 'invalid_name', 'Project name is required');
        }
        $ref = strtolower(trim((string) ($body['ref'] ?? '')));
        $ref = $ref !== '' ? $ref : trim(substr(preg_replace('/[^a-z0-9]+/', '-', strtolower($name)), 0, 40), '-');
        if (strlen($ref) < 3) {
            $ref = 'project-'.bin2hex(random_bytes(3));
        }
        if (! preg_match('/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/D', $ref)) {
            throw new Fail(400, 'invalid_ref', 'A project ID has 3 to 40 small letters, digits and hyphens, and starts with a letter');
        }
        if ($this->projects->has($ref)) {
            if (($body['ref'] ?? '') !== '') {
                throw new Fail(409, 'taken', "The project ID \"{$ref}\" is taken");
            }
            $ref = substr($ref, 0, 33).'-'.bin2hex(random_bytes(3));
        }
        $this->projects->create(mb_substr($name, 0, 100), $ref);
        Webhooks::tell('project.created', ['project' => Webhooks::about($this->install->get('projects')[$ref])], $ref);

        return $ref;
    }

    public function changeProject(string $method, string $ref, array $body, Who $who): Reply
    {
        if (! $who->atLeast(Who::ADMINISTRATOR)) {
            throw new Fail(403, 'forbidden', 'Only owners and administrators change this');
        }
        if ($method === 'DELETE') {
            if ($ref === 'default') {
                throw new Fail(400, 'default_project', 'Cannot delete the default project');
            }
            $entry = $this->install->get('projects')[$ref];
            try {
                isset($entry['branch']) || ($project = $this->projects->find($ref)) === null || (new \Socket\Core\Stripe\Stripe($project))->forget();
            } catch (\Throwable $error) {
                // Stripe out of reach does not keep a project alive
                \Illuminate\Support\Facades\Log::warning($error->getMessage());
            }
            $this->projects->remove($ref);
            Webhooks::tell('project.deleted', ['project' => Webhooks::about($entry)], $ref);
            app(Webhooks::class)->removeOf($ref);

            return Reply::json(['success' => true]);
        }
        $name = trim((string) ($body['name'] ?? ''));
        if ($name === '') {
            throw new Fail(400, 'invalid_name', 'Project name is required');
        }
        if (isset($body['ref']) && $body['ref'] !== $ref) {
            throw new Fail(400, 'fixed_ref', 'The ID of a project cannot be changed in this edition');
        }
        $this->install->change(function (array $config) use ($ref, $name) {
            $config['projects'][$ref]['name'] = mb_substr($name, 0, 100);

            return $config;
        });
        $this->projects->forget($ref);
        Webhooks::tell('project.updated', ['project' => Webhooks::about($this->install->get('projects')[$ref])], $ref);

        return Reply::json((new ProjectApi($this->projects->find($ref), $who))->describe());
    }
}
