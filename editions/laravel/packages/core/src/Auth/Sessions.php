<?php

namespace Socket\Core\Auth;

use Socket\Core\Access;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Sessions, and the two tokens each of them gives out. */
final class Sessions
{
    private Own $own;

    public function __construct(private Project $project, private Settings $settings, private Users $users)
    {
        $this->own = new Own($project);
    }

    /** Refresh tokens are kept as hashes, so a copy of the database signs nobody in */
    private static function hash(string $token): string
    {
        return hash('sha256', $token);
    }

    public static function random(int $length = 32): string
    {
        $letters = 'abcdefghijklmnopqrstuvwxyz234567';
        $text = '';
        foreach (str_split(random_bytes($length)) as $byte) {
            $text .= $letters[ord($byte) & 31];
        }

        return $text;
    }

    /** Signs a user in. @param string $method how: password, otp, oauth, anonymous... */
    public function start(array $user, string $method, string $ip, string $agent, ?string $provider = null, ?int $until = null, ?string $client = null, ?string $scopes = null): array
    {
        if (Users::isBanned($user)) {
            throw new Fail(400, 'user_banned', 'User is banned');
        }

        return $this->project->db->transaction(function () use ($user, $method, $ip, $agent, $provider, $until, $client, $scopes) {
            $now = Time::now();
            if ($this->settings->on('SESSIONS_SINGLE_PER_USER')) {
                // An app that somebody signs in to with this project is no second place where they are signed in here
                $this->own->delete('auth.sessions', ['user_id' => $user['id'], 'oauth_client_id' => $client]);
            }
            $timebox = $this->settings->number('SESSIONS_TIMEBOX');
            $left = array_filter([$timebox > 0 ? $timebox * 3600 : null, $until === null ? null : max(60, $until - time())]);
            $session = [
                'id' => Uuid::v4(), 'user_id' => $user['id'], 'created_at' => $now, 'updated_at' => $now, 'refreshed_at' => null, 'aal' => 'aal1', 'factor_id' => null,
                'amr' => Json::encode([array_filter(['method' => $method, 'timestamp' => time(), 'provider' => $provider])]),
                'user_agent' => mb_substr($agent, 0, 1000), 'ip' => substr($ip, 0, 64), 'not_after' => $left === [] ? null : Time::in(min($left)),
                'oauth_client_id' => $client, 'scopes' => $scopes,
            ];
            $this->own->insert('auth.sessions', $session);
            $user = $this->users->update($user['id'], ['last_sign_in_at' => $now]);

            return $this->answer($user, $session, $this->newToken($session, null));
        });
    }

    private function newToken(array $session, ?string $parent): string
    {
        $token = self::random();
        $this->own->insert('auth.refresh_tokens', ['token' => self::hash($token), 'parent' => $parent, 'session_id' => $session['id'], 'user_id' => $session['user_id']]);

        return $token;
    }

    public function answer(array $user, array $session, string $refresh): array
    {
        $life = max(30, $this->settings->number('JWT_EXP'));

        return [
            'access_token' => $this->accessToken($user, $session, $life), 'token_type' => 'bearer', 'expires_in' => $life, 'expires_at' => time() + $life,
            'refresh_token' => $refresh, 'user' => $this->users->show($user),
        ];
    }

    private function accessToken(array $user, array $session, int $life): string
    {
        $claims = [
            'iss' => $this->settings->issuer(), 'sub' => $user['id'], 'aud' => $user['aud'], 'exp' => time() + $life, 'iat' => time(),
            'email' => $user['email'] ?? '', 'phone' => $user['phone'] ?? '', 'app_metadata' => Json::decode($user['raw_app_meta_data']), 'user_metadata' => Json::decode($user['raw_user_meta_data']),
            'role' => $user['role'], 'aal' => $session['aal'], 'amr' => Json::arrays($session['amr']), 'session_id' => $session['id'], 'is_anonymous' => (bool) $user['is_anonymous'],
        ] + (($session['oauth_client_id'] ?? null) === null ? [] : ['client_id' => $session['oauth_client_id'], 'scope' => (string) $session['scopes']]);
        if ($this->settings->on('HOOK_CUSTOM_ACCESS_TOKEN_ENABLED')) {
            $answer = (new Hook($this->project, $this->settings))->ask('CUSTOM_ACCESS_TOKEN', [
                'user_id' => $user['id'], 'claims' => $claims, 'authentication_method' => $claims['amr'][0]['method'] ?? 'password',
            ]);
            if (is_array($answer['claims'] ?? null)) {
                // A hook adds to the claims. It cannot make a token for someone else or one that never ends.
                $claims = array_intersect_key($claims, array_flip(['iss', 'sub', 'aud', 'exp', 'iat', 'session_id', 'client_id', 'scope'])) + $answer['claims'];
            }
        }

        return (new Access($this->project))->sign($claims);
    }

    /** @param ?string $client the app that asks, where it is one of somebody else's */
    public function refresh(string $token, ?string $client = null): array
    {
        $bad = fn (string $code, string $message) => new Fail(400, $code, $message);
        $result = $this->project->db->transaction(function () use ($token, $bad, $client) {
            $row = $this->project->db->one($this->project->sql('select * from {auth.refresh_tokens} where token = ? for update'), [self::hash($token)]);
            if ($row === null) {
                throw $bad('refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
            }
            $session = $this->own->one('auth.sessions', ['id' => $row['session_id']]);
            $user = $this->users->find($row['user_id']);
            if ($session === null || $user === null) {
                throw $bad('session_not_found', 'Invalid Refresh Token: Session Not Found');
            }
            if ($session['oauth_client_id'] !== $client) {
                throw new OAuthFail(400, 'invalid_client', $client === null ? 'Client authentication required for OAuth session' : 'Client does not match the session\'s OAuth client');
            }
            if (Users::isBanned($user)) {
                throw $bad('user_banned', 'Invalid Refresh Token: User Banned');
            }
            $idle = $this->settings->number('SESSIONS_INACTIVITY_TIMEOUT');
            if (($session['not_after'] !== null && Time::unix($session['not_after']) < time())
                || ($idle > 0 && Time::unix($session['refreshed_at'] ?? $session['created_at']) < time() - $idle * 3600)) {
                throw $bad('session_expired', 'Invalid Refresh Token: Session Expired');
            }
            if ((bool) $row['revoked']) {
                // Two tabs can refresh at once. Later than that, somebody else has a copy of the token.
                if (Time::unix($row['updated_at']) < time() - $this->settings->number('SECURITY_REFRESH_TOKEN_REUSE_INTERVAL')) {
                    return $session['id'];
                }
            } elseif ($this->settings->on('REFRESH_TOKEN_ROTATION_ENABLED')) {
                $this->own->update('auth.refresh_tokens', ['id' => $row['id']], ['revoked' => true, 'updated_at' => Time::now()]);
            } else {
                return $this->answer($user, $session, $token);
            }
            $this->own->update('auth.sessions', ['id' => $session['id']], ['refreshed_at' => Time::now(), 'updated_at' => Time::now()]);

            return $this->answer($user, $session, $this->newToken($session, $row['token']));
        });
        if (is_string($result)) {
            $this->own->delete('auth.sessions', ['id' => $result]);
            throw $bad('refresh_token_already_used', 'Invalid Refresh Token: Already Used');
        }

        return $result;
    }

    /** The session gets a second proof, as after a code from an app. Every other session of the user ends. */
    public function raise(array $user, string $sessionId, string $method, string $factorId): array
    {
        return $this->project->db->transaction(function () use ($user, $sessionId, $method, $factorId) {
            $session = $this->own->one('auth.sessions', ['id' => $sessionId]) ?? throw new Fail(403, 'session_not_found', 'Session from session_id claim in JWT does not exist');
            $amr = array_values(array_filter(Json::arrays($session['amr']), fn ($item) => $item['method'] !== $method));
            array_unshift($amr, ['method' => $method, 'timestamp' => time()]);
            $this->own->update('auth.sessions', ['id' => $sessionId], ['aal' => 'aal2', 'amr' => Json::encode($amr), 'factor_id' => $factorId, 'updated_at' => Time::now()]);
            $this->endOthers($user['id'], $sessionId);
            $this->own->update('auth.refresh_tokens', ['session_id' => $sessionId, 'revoked' => false], ['revoked' => true, 'updated_at' => Time::now()]);
            $session = $this->own->one('auth.sessions', ['id' => $sessionId]);

            return $this->answer($user, $session, $this->newToken($session, null));
        });
    }

    public function find(string $id): ?array
    {
        $id = Uuid::normal($id);

        return $id === null ? null : $this->own->one('auth.sessions', ['id' => $id]);
    }

    public function end(string $userId, ?string $sessionId, string $scope): void
    {
        match ($scope) {
            'local' => $sessionId === null ? null : $this->own->delete('auth.sessions', ['id' => $sessionId, 'user_id' => $userId]),
            'others' => $this->endOthers($userId, $sessionId),
            default => $this->own->delete('auth.sessions', ['user_id' => $userId]),
        };
    }

    public function endOthers(string $userId, ?string $keep): void
    {
        $gone = array_values(array_diff(array_column($this->own->all('auth.sessions', ['user_id' => $userId]), 'id'), [$keep]));
        if ($gone !== []) {
            $this->own->delete('auth.sessions', ['id' => $gone]);
        }
    }
}
