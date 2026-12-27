<?php

namespace Socket\Core\Auth;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Jwt;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Sign-in with a passkey, under the addresses that supabase-js asks. */
final class Passkeys
{
    private const SECONDS = 300;

    private const MOST = 20;

    private Own $own;

    public function __construct(private Project $project, private Settings $settings, private Users $users)
    {
        $this->own = new Own($project);
    }

    public static function isOn(Settings $settings): bool
    {
        return $settings->on('PASSKEY_ENABLED') && self::site($settings) !== '' && self::origins($settings) !== [];
    }

    private static function site(Settings $settings): string
    {
        return strtolower(trim((string) $settings->get('WEBAUTHN_RP_ID')) ?: (string) parse_url($settings->siteUrl(), PHP_URL_HOST));
    }

    /** @return list<string> */
    private static function origins(Settings $settings): array
    {
        $given = preg_split('/[\s,]+/', (string) $settings->get('WEBAUTHN_RP_ORIGINS'), -1, PREG_SPLIT_NO_EMPTY);
        if ($given === [] && ($at = parse_url($settings->siteUrl())) && isset($at['scheme'], $at['host'])) {
            $given = ["{$at['scheme']}://{$at['host']}".(isset($at['port']) ? ":{$at['port']}" : '')];
        }

        return array_map(fn ($origin) => rtrim(strtolower($origin), '/'), $given);
    }

    private function check(): WebAuthn
    {
        if (! self::isOn($this->settings)) {
            throw new Fail(404, 'feature_disabled', 'Passkeys are disabled for this project');
        }

        return new WebAuthn(self::site($this->settings), self::origins($this->settings));
    }

    public static function show(array $row): array
    {
        return array_filter(['id' => $row['id'], 'friendly_name' => $row['friendly_name'], 'created_at' => Time::zulu($row['created_at']), 'last_used_at' => Time::zulu($row['last_used_at'] ?? null)], fn ($value) => $value !== null);
    }

    /** @return list<array> */
    public function all(string $userId): array
    {
        return $this->own->all('auth.webauthn_credentials', ['user_id' => $userId], 'created_at');
    }

    // ------------------------------------------------------------------ the question and its answer

    /** @return array{0:string,1:string,2:int} its id, the challenge, and until when it counts */
    private function ask(string $kind, ?string $userId): array
    {
        $this->project->db->exec($this->project->sql('delete from {auth.webauthn_challenges} where expires_at < ?'), [Time::now()]);
        $challenge = Jwt::pack(random_bytes(32));
        $id = Uuid::v4();
        $this->own->insert('auth.webauthn_challenges', ['id' => $id, 'user_id' => $userId, 'kind' => $kind, 'challenge' => $challenge, 'expires_at' => Time::in(self::SECONDS)]);

        return [$id, $challenge, time() + self::SECONDS];
    }

    /** Each question takes one answer, right or wrong */
    private function answered(string $kind, ?string $userId, mixed $id): string
    {
        $id = Uuid::normal($id);
        $row = $id === null ? null : $this->own->one('auth.webauthn_challenges', ['id' => $id]);
        if ($row === null || $row['kind'] !== $kind || $row['user_id'] !== $userId || Time::unix($row['expires_at']) < time() || $this->project->db->exec($this->project->sql('delete from {auth.webauthn_challenges} where id = ?'), [$id]) !== 1) {
            throw new Fail(422, 'webauthn_challenge_expired', 'WebAuthn challenge has expired, was used, or is unknown. Ask for a new one.');
        }

        return $row['challenge'];
    }

    // ------------------------------------------------------------------ making one

    private function mayAdd(array $user, array $claims): void
    {
        if ($user['is_anonymous']) {
            throw new Fail(422, 'validation_failed', 'An anonymous user needs an email address or another way to sign in first');
        }
        // Otherwise a stolen session of the first step would be turned into a way in that lasts
        $second = array_filter($this->users->factors($user['id']), fn ($factor) => $factor['status'] === 'verified');
        if ($second !== [] && ($claims['aal'] ?? '') !== 'aal2') {
            throw new Fail(403, 'insufficient_aal', 'AAL2 required to add a passkey');
        }
        if (count($this->all($user['id'])) >= self::MOST) {
            throw new Fail(422, 'too_many_passkeys', 'This user has as many passkeys as one can have. Remove one first.');
        }
    }

    public function register(array $user, array $claims): array
    {
        $this->check();
        $this->mayAdd($user, $claims);
        [$id, $challenge, $until] = $this->ask('registration', $user['id']);
        $name = $user['email'] ?? $user['phone'] ?? $user['id'];
        $shown = Json::arrays($user['raw_user_meta_data']);

        return ['challenge_id' => $id, 'expires_at' => $until, 'options' => [
            'rp' => ['id' => self::site($this->settings), 'name' => (string) $this->settings->get('WEBAUTHN_RP_DISPLAY_NAME') ?: self::site($this->settings)],
            'user' => ['id' => Jwt::pack($user['id']), 'name' => $name, 'displayName' => is_string($shown['full_name'] ?? $shown['name'] ?? null) ? ($shown['full_name'] ?? $shown['name']) : $name],
            'challenge' => $challenge, 'pubKeyCredParams' => array_map(fn ($kind) => ['type' => 'public-key', 'alg' => $kind], WebAuthn::kinds()), 'timeout' => self::SECONDS * 1000,
            'excludeCredentials' => array_map(self::describe(...), $this->all($user['id'])),
            'authenticatorSelection' => ['residentKey' => 'required', 'requireResidentKey' => true, 'userVerification' => 'preferred'], 'attestation' => 'none',
        ]];
    }

    private static function describe(array $row): array
    {
        $ways = Json::arrays($row['transports'] ?? '[]');

        return ['type' => 'public-key', 'id' => $row['credential_id']] + ($ways === [] ? [] : ['transports' => array_values($ways)]);
    }

    public function registered(array $user, array $claims, array $body): array
    {
        $check = $this->check();
        $this->mayAdd($user, $claims);
        $made = $check->made($body['credential'] ?? null, $this->answered('registration', $user['id'], $body['challenge_id'] ?? null));
        $hash = hash('sha256', $made['id']);
        if ($this->own->one('auth.webauthn_credentials', ['credential_hash' => $hash]) !== null) {
            throw new Fail(422, 'webauthn_credential_exists', 'This passkey is already in use');
        }
        [, $response] = WebAuthn::parts($body['credential']);
        $ways = array_values(array_filter((array) ($response['transports'] ?? []), fn ($way) => is_string($way) && preg_match('/^[a-z-]{1,20}$/D', $way)));
        $id = Uuid::v4();
        $this->own->insert('auth.webauthn_credentials', ['id' => $id, 'user_id' => $user['id'], 'credential_hash' => $hash, 'credential_id' => Jwt::pack($made['id']), 'public_key' => $made['key'], 'sign_count' => $made['count'], 'friendly_name' => self::name($body['friendly_name'] ?? null), 'transports' => Json::encode(array_slice($ways, 0, 8))]);

        return self::show($this->own->one('auth.webauthn_credentials', ['id' => $id]));
    }

    private static function name(mixed $name): ?string
    {
        $name = is_string($name) ? trim($name) : '';
        if (mb_strlen($name) > 120) {
            throw new Fail(400, 'validation_failed', 'friendly_name has up to 120 characters');
        }

        return $name === '' ? null : $name;
    }

    // ------------------------------------------------------------------ using one

    public function begin(): array
    {
        $this->check();
        [$id, $challenge, $until] = $this->ask('authentication', null);

        // No list of keys: the browser offers those it has for this website, and nobody learns who has an account
        return ['challenge_id' => $id, 'expires_at' => $until, 'options' => ['challenge' => $challenge, 'timeout' => self::SECONDS * 1000, 'rpId' => self::site($this->settings), 'allowCredentials' => [], 'userVerification' => 'preferred']];
    }

    /** @return array the user whose passkey it is */
    public function finish(array $body): array
    {
        $check = $this->check();
        $challenge = $this->answered('authentication', null, $body['challenge_id'] ?? null);
        [$id, $response] = WebAuthn::parts($body['credential'] ?? null);
        $row = $this->own->one('auth.webauthn_credentials', ['credential_hash' => hash('sha256', $id)]);
        $user = $row === null ? null : $this->users->find($row['user_id']);
        if ($user === null) {
            throw new Fail(400, 'webauthn_credential_not_found', 'This passkey is not known here');
        }
        $handle = $response['userHandle'] ?? null;
        if ($handle !== null && $handle !== '' && $handle !== Jwt::pack($user['id'])) {
            throw new Fail(400, 'validation_failed', 'The passkey was not accepted: it belongs to somebody else');
        }
        $used = $check->used($response, $challenge, $row['public_key']);
        // Most passkeys always say 0. One that counts and goes back has been copied.
        if (($used['count'] !== 0 || (int) $row['sign_count'] !== 0) && $used['count'] <= (int) $row['sign_count']) {
            throw new Fail(400, 'validation_failed', 'The passkey was not accepted: there seems to be a copy of it');
        }
        if (Users::isBanned($user)) {
            throw new Fail(403, 'user_banned', 'User is banned');
        }
        $this->own->update('auth.webauthn_credentials', ['id' => $row['id']], ['sign_count' => $used['count'], 'last_used_at' => Time::now()]);

        return $user;
    }

    // ------------------------------------------------------------------ looking after them

    private function mine(string $userId, string $id): array
    {
        $id = Uuid::normal($id);

        return ($id === null ? null : $this->own->one('auth.webauthn_credentials', ['id' => $id, 'user_id' => $userId])) ?? throw new Fail(404, 'webauthn_credential_not_found', 'Passkey not found');
    }

    public function rename(array $user, string $id, array $body): array
    {
        $row = $this->mine($user['id'], $id);
        $this->own->update('auth.webauthn_credentials', ['id' => $row['id']], ['friendly_name' => self::name($body['friendly_name'] ?? null), 'updated_at' => Time::now()]);

        return self::show($this->mine($user['id'], $id));
    }

    public function remove(string $userId, string $id): void
    {
        $this->own->delete('auth.webauthn_credentials', ['id' => $this->mine($userId, $id)['id']]);
    }
}
