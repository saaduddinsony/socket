<?php

namespace Socket\Core\Auth;

use Socket\Core\Access;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Managing users with the service key: /auth/v1/admin and /auth/v1/invite. */
final class Admin
{
    private Request $request;

    /** @var array<string,mixed> */
    private array $body;

    public function __construct(private Project $project, private Settings $settings, private Users $users, private Sessions $sessions, private Links $links) {}

    public function handle(Request $request, string $path, array $body): Reply
    {
        $this->request = $request;
        $this->body = $body;
        $token = Access::bearer($request) ?: $request->header('apikey');
        $access = new Access($this->project);
        $claims = $access->claims($token);
        if ($access->keyRole($token) !== 'service_role' && ! (($claims['role'] ?? '') === 'service_role' && ! \Socket\Core\Support\Jwt::expired($claims))) {
            throw new Fail(403, 'not_admin', 'User not allowed');
        }
        $method = $request->method;
        if ($path === '/invite' && $method === 'POST') {
            return $this->invite();
        }
        if ($path === '/admin/users') {
            return $method === 'POST' ? $this->create() : $this->list();
        }
        if ($path === '/admin/generate_link' && $method === 'POST') {
            return $this->generateLink();
        }
        if ($path === '/admin/audit') {
            return $this->auditList();
        }
        if (preg_match('#^/admin/sso/providers(?:/([^/]+))?$#', $path, $m)) {
            return (new Sso($this->project, $this->settings))->admin($method, $m[1] ?? null, $this->body);
        }
        if (preg_match('#^/admin/oauth/clients(?:/([^/]+)(/regenerate_secret)?)?$#D', $path, $m)) {
            return (new OAuthServer($this->project, $this->settings, $this->users, $this->sessions))->admin($method, $m[1] ?? null, isset($m[2]), $this->body);
        }
        if (preg_match('#^/admin/custom-providers(?:/(.+))?$#', $path, $m)) {
            return $this->customProviders($method, isset($m[1]) ? rawurldecode($m[1]) : null);
        }
        if (preg_match('#^/admin/users/([^/]+)$#', $path, $m)) {
            $user = $this->must($m[1]);

            return match ($method) {
                'GET' => Reply::json($this->users->show($user)),
                'PUT' => $this->update($user),
                'DELETE' => $this->delete($user),
                default => throw new Fail(405, 'not_found', 'Method not allowed'),
            };
        }
        if (preg_match('#^/admin/users/([^/]+)/factors$#', $path, $m)) {
            return Reply::json(array_map(Mfa::show(...), $this->users->factors($this->must($m[1])['id'])));
        }
        if (preg_match('#^/admin/users/([^/]+)/passkeys(?:/([^/]+))?$#', $path, $m)) {
            $keys = new Passkeys($this->project, $this->settings, $this->users);
            $user = $this->must($m[1]);
            if ($method === 'GET' && ! isset($m[2])) {
                return Reply::json(array_map(Passkeys::show(...), $keys->all($user['id'])));
            }
            if ($method === 'DELETE' && isset($m[2])) {
                $keys->remove($user['id'], $m[2]);

                return Reply::none(204);
            }
        }
        if (preg_match('#^/admin/users/([^/]+)/factors/([^/]+)$#', $path, $m) && $method === 'DELETE') {
            return Reply::json((new Mfa($this->project, $this->settings, $this->users, $this->links, $this->sessions))->remove($this->must($m[1])['id'], $m[2]));
        }
        throw new Fail(404, 'not_found', 'There is nothing at this address');
    }

    private function must(string $id): array
    {
        if (Uuid::normal($id) === null) {
            throw new Fail(404, 'validation_failed', 'user_id must be an UUID');
        }

        return $this->users->find($id) ?? throw new Fail(404, 'user_not_found', 'User not found');
    }

    private function list(): Reply
    {
        $page = max(1, (int) ($this->request->param('page') ?? 1));
        $size = min(1000, max(1, (int) ($this->request->param('per_page') ?? 50)));
        $filter = trim($this->request->param('filter') ?? '');
        $where = '';
        $params = [];
        if ($filter !== '') {
            $like = '%'.addcslashes(mb_strtolower($filter), '\\%_').'%';
            $where = ' where lower(email) like ? or phone like ? or lower('.($this->project->db->mysql ? 'cast(raw_user_meta_data as char)' : 'raw_user_meta_data::text').') like ?';
            $params = [$like, $like, $like];
        }
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        $total = (int) $db->value($sql('select count(*) from {auth.users}'.$where), $params);
        $rows = $db->all($sql("select * from {auth.users}{$where} order by created_at desc, id limit {$size} offset ".(($page - 1) * $size)), $params);
        $ids = array_column($rows, 'id');
        $own = new Own($this->project);
        $identities = $factors = [];
        foreach ($ids === [] ? [] : $own->all('auth.identities', ['user_id' => $ids]) as $identity) {
            $identities[$identity['user_id']][] = $identity;
        }
        foreach ($ids === [] ? [] : $own->all('auth.mfa_factors', ['user_id' => $ids]) as $factor) {
            $factors[$factor['user_id']][] = $factor;
        }
        $last = max(1, (int) ceil($total / $size));
        $links = $page < $last ? ['<'.$this->settings->issuer().'/admin/users?page='.($page + 1)."&per_page={$size}>; rel=\"next\""] : [];
        $links[] = '<'.$this->settings->issuer()."/admin/users?page={$last}&per_page={$size}>; rel=\"last\"";

        return Reply::json(['users' => array_map(fn ($user) => $this->users->show($user, $identities[$user['id']] ?? [], $factors[$user['id']] ?? []), $rows), 'aud' => 'authenticated'], 200, ['x-total-count' => (string) $total, 'link' => implode(', ', $links)]);
    }

    /** The fields that creating and changing a user share */
    private function fields(?array $user): array
    {
        $body = $this->body;
        $set = [];
        if (is_string($body['password'] ?? null) && $body['password'] !== '') {
            $set['encrypted_password'] = Users::hash($this->users->checkPassword($body['password']));
        } elseif (is_string($body['password_hash'] ?? null) && $body['password_hash'] !== '') {
            $set['encrypted_password'] = self::knownHash($body['password_hash']);
        }
        if (isset($body['email']) && $body['email'] !== '') {
            $set['email'] = Users::email($body['email']);
        }
        if (isset($body['phone']) && $body['phone'] !== '') {
            $set['phone'] = Users::phone($body['phone']);
        }
        if (($body['email_confirm'] ?? false) === true) {
            $set['email_confirmed_at'] = Time::now();
        }
        if (($body['phone_confirm'] ?? false) === true) {
            $set['phone_confirmed_at'] = Time::now();
        }
        if (is_string($body['role'] ?? null) && $body['role'] !== '') {
            if (! in_array($body['role'], ['authenticated', 'anon', 'service_role'], true)) {
                throw new Fail(400, 'validation_failed', 'This project has the roles anon, authenticated and service_role');
            }
            $set['role'] = $body['role'];
        }
        foreach (['user_metadata' => 'raw_user_meta_data', 'app_metadata' => 'raw_app_meta_data'] as $name => $column) {
            if (isset($body[$name])) {
                $given = Users::plain(Json::decode(Json::encode($body[$name])));
                $set[$column] = $user === null ? $given : Users::merge($user[$column], $given);
            }
        }
        if (isset($body['ban_duration'])) {
            $set['banned_until'] = $body['ban_duration'] === 'none' ? null : Time::in(self::duration((string) $body['ban_duration']));
        }

        return $set;
    }

    public static function knownHash(string $hash): string
    {
        if (! preg_match('/^\$(2[abxy]\$\d\d\$[.\/A-Za-z0-9]{53}|argon2(i|id)\$.+)$/', $hash)) {
            throw new Fail(400, 'validation_failed', 'The password hash must be bcrypt or Argon2');
        }

        return $hash;
    }

    private static function duration(string $text): int
    {
        $seconds = 0;
        if (! preg_match('/^(\d+(\.\d+)?(ns|us|ms|s|m|h))+$/', $text)) {
            throw new Fail(400, 'validation_failed', 'invalid format for ban duration: time: invalid duration "'.$text.'"');
        }
        preg_match_all('/(\d+(?:\.\d+)?)(ns|us|ms|s|m|h)/', $text, $parts, PREG_SET_ORDER);
        foreach ($parts as [, $number, $unit]) {
            $seconds += $number * ['ns' => 0, 'us' => 0, 'ms' => 0.001, 's' => 1, 'm' => 60, 'h' => 3600][$unit];
        }

        return (int) min($seconds, 200 * 365 * 86_400);
    }

    private function create(): Reply
    {
        $set = $this->fields(null);
        if (! isset($set['email']) && ! isset($set['phone'])) {
            throw new Fail(400, 'validation_failed', 'Cannot create a user without either an email or phone');
        }
        if (isset($set['email']) && $this->users->byEmail($set['email']) !== null) {
            throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
        }
        if (isset($set['phone']) && $this->users->byPhone($set['phone']) !== null) {
            throw new Fail(422, 'phone_exists', 'A user with this phone number has already been registered');
        }
        $id = Uuid::v4();
        if (isset($this->body['id'])) {
            $id = Uuid::normal($this->body['id']) ?? throw new Fail(400, 'validation_failed', 'ID must conform to the uuid v4 format');
        }
        $identities = [];
        if (isset($set['email'])) {
            $identities[] = Users::emailIdentity($id, $set['email'], isset($set['email_confirmed_at']));
        }
        if (isset($set['phone'])) {
            $identities[] = Users::phoneIdentity($id, $set['phone'], isset($set['phone_confirmed_at']));
        }
        $user = $this->users->create(['id' => $id] + $set, $identities);
        $this->users->audit('user_signedup', $user, $this->request->ip, ['by' => 'service_role']);

        return Reply::json($this->users->show($user));
    }

    private function update(array $user): Reply
    {
        $set = $this->fields($user);
        if (isset($set['email']) && $set['email'] !== $user['email']) {
            if ($this->users->byEmail($set['email']) !== null) {
                throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
            }
            $own = new Own($this->project);
            $identity = Users::emailIdentity($user['id'], $set['email'], true);
            if ($own->update('auth.identities', ['user_id' => $user['id'], 'provider' => 'email'], ['email' => $set['email'], 'identity_data' => Json::encode($identity['data'])]) === 0) {
                $this->users->addIdentity($user['id'], $identity);
            }
        }
        if (isset($set['phone']) && $set['phone'] !== $user['phone']) {
            if ($this->users->byPhone($set['phone']) !== null) {
                throw new Fail(422, 'phone_exists', 'A user with this phone number has already been registered');
            }
            $this->users->keepIdentity($user['id'], Users::phoneIdentity($user['id'], $set['phone'], isset($set['phone_confirmed_at']) || $user['phone_confirmed_at'] !== null));
        }
        if ($set !== []) {
            $user = $this->users->update($user['id'], $set);
        }
        if (isset($set['encrypted_password']) || (isset($set['banned_until']))) {
            $this->sessions->end($user['id'], null, 'global');
        }
        $this->users->audit('user_modified', $user, $this->request->ip);

        return Reply::json($this->users->show($user));
    }

    private function delete(array $user): Reply
    {
        if (($this->body['should_soft_delete'] ?? false) === true) {
            // The row stays, so that rows which point at it do, and says nothing about the person any more
            $this->sessions->end($user['id'], null, 'global');
            (new Own($this->project))->delete('auth.identities', ['user_id' => $user['id']]);
            $this->users->update($user['id'], ['email' => null, 'phone' => null, 'encrypted_password' => null, 'raw_user_meta_data' => '{}', 'raw_app_meta_data' => '{}', 'deleted_at' => Time::now(), 'banned_until' => Time::in(200 * 365 * 86_400)]);
        } else {
            $this->users->delete($user['id']);
        }
        $this->users->audit('user_deleted', $user, $this->request->ip);

        return Reply::json(new \stdClass);
    }

    private function invited(string $email, array $data): array
    {
        $there = $this->users->byEmail($email);
        if ($there !== null) {
            if ($there['email_confirmed_at'] !== null) {
                throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
            }

            return $there;
        }
        $id = Uuid::v4();

        return $this->users->create(['id' => $id, 'email' => $email, 'invited_at' => Time::now(), 'raw_user_meta_data' => $data], [Users::emailIdentity($id, $email)]);
    }

    private function data(): array
    {
        return Users::plain(Json::decode(Json::encode($this->body['data'] ?? new \stdClass)));
    }

    private function invite(): Reply
    {
        $email = Users::email($this->body['email'] ?? null);
        $user = $this->invited($email, $this->data());
        $this->links->mail($user, 'invite', $email, $this->request->param('redirect_to') ?? ($this->request->header('redirect_to') ?: null));
        $user = $this->users->update($user['id'], ['invited_at' => Time::now(), 'confirmation_sent_at' => Time::now()]);
        $this->users->audit('user_invited', $user, $this->request->ip);

        return Reply::json($this->users->show($user));
    }

    private function generateLink(): Reply
    {
        $type = (string) ($this->body['type'] ?? '');
        $email = Users::email($this->body['email'] ?? null);
        $redirect = is_string($this->body['redirect_to'] ?? null) ? $this->body['redirect_to'] : ($this->request->param('redirect_to') ?? null);
        $user = $this->users->byEmail($email);
        $to = $email;
        switch ($type) {
            case 'signup':
                if ($user !== null && $user['email_confirmed_at'] !== null) {
                    throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
                }
                $hash = Users::hash($this->users->checkPassword($this->body['password'] ?? null));
                $id = Uuid::v4();
                $user = $user === null ? $this->users->create(['id' => $id, 'email' => $email, 'encrypted_password' => $hash, 'raw_user_meta_data' => $this->data()], [Users::emailIdentity($id, $email)])
                    : $this->users->update($user['id'], ['encrypted_password' => $hash]);
                break;
            case 'invite':
                $user = $this->invited($email, $this->data());
                break;
            case 'magiclink':
            case 'recovery':
                if ($user === null) {
                    if ($type === 'recovery') {
                        throw new Fail(404, 'user_not_found', 'User with this email not found');
                    }
                    $id = Uuid::v4();
                    $user = $this->users->create(['id' => $id, 'email' => $email, 'raw_user_meta_data' => $this->data()], [Users::emailIdentity($id, $email)]);
                }
                break;
            case 'email_change_current':
            case 'email_change_new':
                $user ?? throw new Fail(404, 'user_not_found', 'User with this email not found');
                $new = Users::email($this->body['new_email'] ?? null);
                if ($this->users->byEmail($new) !== null) {
                    throw new Fail(422, 'email_exists', 'A user with this email address has already been registered');
                }
                $user = $this->users->update($user['id'], ['new_email' => $new, 'email_change_sent_at' => Time::now()]);
                $to = $type === 'email_change_new' ? $new : $email;
                break;
            default:
                throw new Fail(400, 'validation_failed', 'Invalid email action link type requested: '.$type);
        }
        $made = $this->links->make($user, $type, $to, $redirect);

        return Reply::json($this->users->show($user) + ['action_link' => $made['link'], 'email_otp' => $made['code'], 'hashed_token' => $made['hash'], 'verification_type' => $type, 'redirect_to' => $this->settings->redirect($redirect)]);
    }

    private function auditList(): Reply
    {
        $size = min(1000, max(1, (int) ($this->request->param('per_page') ?? 50)));
        $page = max(1, (int) ($this->request->param('page') ?? 1));
        $rows = $this->project->db->all($this->project->sql("select * from {auth.audit_log_entries} order by created_at desc limit {$size} offset ".(($page - 1) * $size)));

        return Reply::json(array_map(fn ($row) => ['id' => $row['id'], 'payload' => Json::arrays($row['payload']), 'created_at' => Time::zulu($row['created_at']), 'ip_address' => $row['ip_address']], $rows));
    }

    // ------------------------------------------------------------------ sign-in providers of the owner's own

    private function customProviders(string $method, ?string $name): Reply
    {
        $all = $this->project->setting('auth_providers', []);
        $show = fn (array $provider) => array_diff_key($provider, ['client_secret' => 1]);
        $at = null;
        foreach ($all as $index => $provider) {
            if ($name !== null && in_array($name, [$provider['identifier'], $provider['id']], true)) {
                $at = $index;
            }
        }
        if ($name !== null && $at === null) {
            throw new Fail(404, 'provider_not_found', 'Custom provider not found');
        }
        if ($method === 'GET') {
            return Reply::json($name === null ? ['providers' => array_map($show, $all)] : $show($all[$at]));
        }
        if ($method === 'DELETE' && $at !== null) {
            array_splice($all, $at, 1);
            $this->save($all);

            return Reply::none(204);
        }
        if (! in_array($method, $name === null ? ['POST'] : ['PUT', 'PATCH'], true)) {
            throw new Fail(405, 'not_found', 'Method not allowed');
        }
        $body = json_decode(Json::encode($this->body), true);
        $allowed = ['provider_type', 'identifier', 'name', 'client_id', 'client_secret', 'acceptable_client_ids', 'scopes', 'pkce_enabled', 'attribute_mapping', 'authorization_params', 'enabled', 'email_optional', 'issuer', 'discovery_url', 'skip_nonce_check', 'authorization_url', 'token_url', 'userinfo_url', 'jwks_uri'];
        $provider = array_intersect_key($body, array_flip($allowed));
        if ($at !== null) {
            $provider = array_diff_key($provider, ['identifier' => 1, 'provider_type' => 1]) + $all[$at];
        }
        if (! preg_match('/^custom:[a-z0-9][a-z0-9:_-]{0,60}$/', (string) ($provider['identifier'] ?? ''))) {
            throw new Fail(400, 'validation_failed', 'identifier must begin with "custom:" and have only small letters, digits, "-" and "_"');
        }
        if ($at === null && in_array($provider['identifier'], array_column($all, 'identifier'), true)) {
            throw new Fail(422, 'conflict', 'A provider with this identifier already exists');
        }
        $oidc = ($provider['provider_type'] ?? '') === 'oidc';
        foreach ($oidc ? ['name', 'client_id', 'issuer'] : ['name', 'client_id', 'authorization_url', 'token_url', 'userinfo_url'] as $field) {
            if (! is_string($provider[$field] ?? null) || $provider[$field] === '') {
                throw new Fail(400, 'validation_failed', "{$field} is required");
            }
        }
        foreach (['issuer', 'discovery_url', 'authorization_url', 'token_url', 'userinfo_url', 'jwks_uri'] as $field) {
            if (($provider[$field] ?? '') !== '' && ! preg_match('#^https://#', $provider[$field])) {
                throw new Fail(400, 'validation_failed', "{$field} must be an https address");
            }
            if (($provider[$field] ?? '') !== '' && $provider[$field] !== ($all[$at ?? -1][$field] ?? null) && ($why = Outside::wrong($provider[$field], $this->project->url())) !== null) {
                throw new Fail(400, 'validation_failed', "{$field}: {$why}");
            }
        }
        $now = Time::zulu(Time::now());
        $provider = ['updated_at' => $now] + $provider + ['id' => Uuid::v4(), 'provider_type' => 'oauth2', 'enabled' => true, 'pkce_enabled' => true, 'created_at' => $now];
        $at === null ? $all[] = $provider : $all[$at] = $provider;
        $this->save($all);

        return Reply::json($show($provider), $at === null ? 201 : 200);
    }

    private function save(array $providers): void
    {
        $settings = ['auth_providers' => array_values($providers)] + $this->project->settings;
        $this->project->host?->saveSettings($this->project, $settings);
        $this->project->settings = $settings;
    }
}
