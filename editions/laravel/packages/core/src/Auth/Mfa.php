<?php

namespace Socket\Core\Auth;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Qr;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** The second step of a sign-in: a code from an authenticator app, or one that goes to a phone. */
final class Mfa
{
    private Own $own;

    public function __construct(private Project $project, private Settings $settings, private Users $users, private Links $links, private Sessions $sessions)
    {
        $this->own = new Own($project);
    }

    public static function show(array $factor): array
    {
        return array_filter([
            'id' => $factor['id'], 'friendly_name' => $factor['friendly_name'], 'factor_type' => $factor['factor_type'], 'status' => $factor['status'], 'phone' => $factor['phone'] ?? null,
            'created_at' => Time::zulu($factor['created_at']), 'updated_at' => Time::zulu($factor['updated_at']), 'last_challenged_at' => Time::zulu($factor['last_challenged_at'] ?? null),
        ], fn ($value) => $value !== null);
    }

    public function enroll(array $user, array $claims, array $body): array
    {
        $type = $body['factor_type'] ?? '';
        if (! in_array($type, ['totp', 'phone'], true)) {
            throw new Fail(400, 'validation_failed', 'factor_type needs to be totp or phone');
        }
        if (! $this->settings->on('MFA_'.strtoupper($type).'_ENROLL_ENABLED')) {
            throw new Fail(422, "mfa_{$type}_enroll_not_enabled", 'MFA enroll is disabled for '.self::SAID[$type]);
        }
        $phone = $type === 'phone' ? Users::phone($body['phone'] ?? null) : null;
        $factors = $this->users->factors($user['id']);
        $verified = array_filter($factors, fn ($factor) => $factor['status'] === 'verified');
        if ($verified !== [] && ($claims['aal'] ?? '') !== 'aal2') {
            throw new Fail(403, 'insufficient_aal', 'AAL2 required to enroll a new factor');
        }
        if (count($verified) >= $this->settings->number('MFA_MAX_ENROLLED_FACTORS') || count($factors) >= 20) {
            throw new Fail(422, 'too_many_enrolled_mfa_factors', 'Maximum number of verified factors reached, unenroll to continue');
        }
        if ($phone !== null && in_array('phone', array_column($verified, 'factor_type'), true)) {
            throw new Fail(422, 'mfa_verified_factor_exists', 'A verified phone factor already exists, unenroll the existing factor to continue');
        }
        $name = mb_substr(trim((string) ($body['friendly_name'] ?? '')), 0, 100);
        foreach ($factors as $factor) {
            if ($factor['status'] !== 'verified' && (Time::unix($factor['created_at']) < time() - 300 || ($phone !== null && $factor['phone'] === $phone))) {
                $this->own->delete('auth.mfa_factors', ['id' => $factor['id']]);
            } elseif ($name !== '' && $factor['friendly_name'] === $name) {
                throw new Fail(422, 'mfa_factor_name_conflict', "A factor with the friendly name \"{$name}\" for this user already exists");
            }
        }
        $id = Uuid::v4();
        if ($phone !== null) {
            $this->own->insert('auth.mfa_factors', ['id' => $id, 'user_id' => $user['id'], 'friendly_name' => $name === '' ? null : $name, 'factor_type' => 'phone', 'status' => 'unverified', 'phone' => $phone]);

            return ['id' => $id, 'type' => 'phone', 'friendly_name' => $name, 'phone' => $phone];
        }
        $secret = self::base32(random_bytes(20));
        $this->own->insert('auth.mfa_factors', ['id' => $id, 'user_id' => $user['id'], 'friendly_name' => $name === '' ? null : $name, 'factor_type' => 'totp', 'status' => 'unverified', 'secret' => $secret]);
        $issuer = (string) ($body['issuer'] ?? parse_url($this->settings->siteUrl(), PHP_URL_HOST));
        $uri = 'otpauth://totp/'.rawurlencode($issuer).':'.rawurlencode($user['email'] ?? $user['phone'] ?? $user['id']).'?'.http_build_query(['algorithm' => 'SHA1', 'digits' => 6, 'issuer' => $issuer, 'period' => 30, 'secret' => $secret]);

        return ['id' => $id, 'type' => 'totp', 'friendly_name' => $name, 'totp' => ['qr_code' => Qr::svg($uri), 'secret' => $secret, 'uri' => $uri]];
    }

    private function factor(array $user, string $id): array
    {
        $id = Uuid::normal($id);

        return ($id === null ? null : $this->own->one('auth.mfa_factors', ['id' => $id, 'user_id' => $user['id']])) ?? throw new Fail(404, 'mfa_factor_not_found', 'Factor not found');
    }

    public function challenge(array $user, string $factorId, string $ip, array $body = []): array
    {
        $factor = $this->factor($user, $factorId);
        $this->mayVerify($factor);
        $phone = $factor['factor_type'] === 'phone' ? (string) $factor['phone'] : null;
        $channel = Texts::channel($body['channel'] ?? null);
        if ($phone !== null) {
            $this->links->texts->may($phone, 'MFA_PHONE_MAX_FREQUENCY');
        }
        $code = $phone === null ? null : $this->links->texts->code($phone, 'MFA_PHONE_OTP_LENGTH');
        $this->own->delete('auth.mfa_challenges', ['factor_id' => $factor['id']]);
        $id = Uuid::v4();
        $this->own->insert('auth.mfa_challenges', ['id' => $id, 'factor_id' => $factor['id'], 'expires_at' => Time::in(300), 'ip_address' => substr($ip, 0, 64), 'data' => $code === null ? null : Json::encode(['code' => Seal::code($this->project, $id, $code)])]);
        $this->own->update('auth.mfa_factors', ['id' => $factor['id']], ['last_challenged_at' => Time::now()]);
        if ($phone !== null) {
            $this->links->texts->send($user, $phone, $code, $channel, 'MFA_PHONE_TEMPLATE');
        }

        return ['id' => $id, 'type' => $factor['factor_type'], 'expires_at' => time() + 300];
    }

    private const SAID = ['totp' => 'TOTP', 'phone' => 'Phone'];

    private function mayVerify(array $factor): void
    {
        $type = $factor['factor_type'];
        if (! isset(self::SAID[$type]) || ! $this->settings->on('MFA_'.strtoupper($type).'_VERIFY_ENABLED')) {
            throw new Fail(422, "mfa_{$type}_verify_not_enabled", 'MFA verification is disabled for '.(self::SAID[$type] ?? $type));
        }
    }

    /** Lets the app's own function decide about a try with a code */
    private function tried(array $user, array $factor, bool $right): void
    {
        if (! $this->settings->on('HOOK_MFA_VERIFICATION_ATTEMPT_ENABLED')) {
            return;
        }
        $answer = (new Hook($this->project, $this->settings))->decide('MFA_VERIFICATION_ATTEMPT', ['factor_id' => $factor['id'], 'factor_type' => $factor['factor_type'], 'user_id' => $user['id'], 'valid' => $right],
            'mfa_verification_rejected', 'Further MFA verification attempts will be rejected.');
        if (isset($answer['refused'])) {
            $this->sessions->end($user['id'], null, 'global');
            throw $answer['refused'];
        }
    }

    /** @return array the factor, once the code was right */
    public function verify(array $user, string $factorId, array $body): array
    {
        $factor = $this->factor($user, $factorId);
        $this->mayVerify($factor);
        $challengeId = Uuid::normal($body['challenge_id'] ?? null);
        $challenge = $challengeId === null ? null : $this->own->one('auth.mfa_challenges', ['id' => $challengeId, 'factor_id' => $factor['id']]);
        if ($challenge === null) {
            throw new Fail(404, 'mfa_factor_not_found', 'MFA factor with the provided challenge ID not found');
        }
        if ($challenge['verified_at'] !== null || Time::unix($challenge['expires_at']) < time()) {
            throw new Fail(422, 'mfa_challenge_expired', 'MFA challenge '.$challenge['id'].' has expired, verify against another challenge or create a new challenge.');
        }
        $limits = new Limits($this->project);
        $limits->check('mfa', $factor['id'], 10);
        $code = is_scalar($body['code'] ?? null) ? trim((string) $body['code']) : '';
        $byPhone = $factor['factor_type'] === 'phone';
        $wrong = new Fail(422, 'mfa_verification_failed', $byPhone ? 'Invalid MFA Phone code entered' : 'Invalid TOTP code entered');
        if ($byPhone) {
            $step = null;
            $right = $this->links->texts->isTheirs((string) $factor['phone']) ? $this->links->texts->isRight((string) $factor['phone'], $code)
                : hash_equals((string) (Json::arrays($challenge['data'])['code'] ?? '-'), Seal::code($this->project, (string) $challenge['id'], $code));
        } else {
            $step = self::match((string) $factor['secret'], $code);
            // The same code does not work twice
            $right = $step !== null && (int) $factor['last_used'] < $step;
        }
        if (! $right) {
            $limits->hit('mfa', $factor['id'], 300);
        }
        $this->tried($user, $factor, $right);
        if (! $right) {
            throw $wrong;
        }
        if ($byPhone) {
            if ($this->project->db->exec($this->project->sql('update {auth.mfa_challenges} set verified_at = ? where id = ? and verified_at is null'), [Time::now(), $challenge['id']]) !== 1) {
                throw $wrong;
            }
            $this->own->update('auth.mfa_factors', ['id' => $factor['id']], ['status' => 'verified', 'updated_at' => Time::now()]);
        } elseif ($this->project->db->exec($this->project->sql('update {auth.mfa_factors} set last_used = ?, status = \'verified\', updated_at = ? where id = ? and (last_used is null or last_used <> ?)'), [(string) $step, Time::now(), $factor['id'], (string) $step]) !== 1) {
            throw $wrong;
        } else {
            $this->own->update('auth.mfa_challenges', ['id' => $challenge['id']], ['verified_at' => Time::now()]);
        }
        $limits->clear('mfa', $factor['id']);
        if ($factor['status'] !== 'verified') {
            $this->links->tell($user, 'MFA_FACTOR_ENROLLED', ['FactorType' => $factor['factor_type']]);
        }
        foreach ($this->users->factors($user['id']) as $other) {
            if ($other['status'] === 'unverified') {
                $this->own->delete('auth.mfa_factors', ['id' => $other['id']]);
            }
        }

        return $factor;
    }

    public function unenroll(array $user, array $claims, string $factorId): array
    {
        $factor = $this->factor($user, $factorId);
        if ($factor['status'] === 'verified' && ($claims['aal'] ?? '') !== 'aal2') {
            throw new Fail(422, 'insufficient_aal', 'AAL2 required to unenroll verified factor');
        }
        $this->own->delete('auth.mfa_factors', ['id' => $factor['id']]);
        if ($factor['status'] === 'verified') {
            $this->links->tell($user, 'MFA_FACTOR_UNENROLLED', ['FactorType' => $factor['factor_type']]);
        }

        return ['id' => $factor['id']];
    }

    public function remove(string $userId, string $factorId): array
    {
        $factor = $this->factor(['id' => $userId], $factorId);
        $this->own->delete('auth.mfa_factors', ['id' => $factor['id']]);

        return self::show($factor);
    }

    // ------------------------------------------------------------------ RFC 6238

    private const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

    private static function base32(string $bytes): string
    {
        $bits = '';
        foreach (str_split($bytes) as $byte) {
            $bits .= str_pad(decbin(ord($byte)), 8, '0', STR_PAD_LEFT);
        }

        return implode('', array_map(fn ($five) => self::LETTERS[bindec(str_pad($five, 5, '0'))], str_split($bits, 5)));
    }

    private static function unbase32(string $text): string
    {
        $bits = '';
        foreach (str_split(strtoupper(rtrim($text, '='))) as $letter) {
            $bits .= str_pad(decbin((int) strpos(self::LETTERS, $letter)), 5, '0', STR_PAD_LEFT);
        }

        return implode('', array_map(fn ($eight) => strlen($eight) === 8 ? chr(bindec($eight)) : '', str_split($bits, 8)));
    }

    public static function code(string $secret, int $step): string
    {
        $hash = hash_hmac('sha1', pack('J', $step), self::unbase32($secret), true);
        $at = ord($hash[19]) & 15;

        return str_pad((string) ((unpack('N', substr($hash, $at, 4))[1] & 0x7FFFFFFF) % 1_000_000), 6, '0', STR_PAD_LEFT);
    }

    /** The half minute a code belongs to, one before and one after now included */
    private static function match(string $secret, string $code): ?int
    {
        $now = intdiv(time(), 30);
        $found = null;
        foreach ([$now - 1, $now, $now + 1] as $step) {
            if (hash_equals(self::code($secret, $step), trim($code))) {
                $found = $step;
            }
        }

        return $found;
    }
}
