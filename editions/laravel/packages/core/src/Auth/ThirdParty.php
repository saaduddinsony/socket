<?php

namespace Socket\Core\Auth;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Jwt;
use Socket\Core\Support\Oidc;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * Other sign-in services whose tokens this project accepts: Clerk, Firebase, Auth0, Amazon Cognito, WorkOS or any
 * issuer of OpenID Connect. Their public keys are kept here. Whoever comes with such a token is a signed-in user,
 * whatever role the token asks for.
 */
final class ThirdParty
{
    private const MOST = 10;

    private const MOST_KEYS = 20;

    /** Services change their keys; Firebase does every few days and shows the next ones hours ahead */
    private const REFRESH_SECONDS = 3600;

    private const ISSUERS = 'auth.third_party_issuers';

    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    // ------------------------------------------------------------------ tokens

    private static function peek(string $token): array
    {
        $claims = json_decode(Jwt::unpack(explode('.', $token)[1] ?? '') ?? '', true);

        return is_array($claims) ? $claims : [];
    }

    private function issuerOf(string $token): ?array
    {
        if (strlen($token) > 16_384 || substr_count($token, '.') !== 2) {
            return null;
        }
        $issuer = self::peek($token)['iss'] ?? null;

        return is_string($issuer) && $issuer !== '' && strlen($issuer) <= 255 ? $this->own->one(self::ISSUERS, ['issuer' => $issuer]) : null;
    }

    /** @return ?array<string,mixed> the claims of a token that one of the services has signed and that is still good */
    public function claims(string $token): ?array
    {
        $issuer = $this->issuerOf($token);
        if ($issuer === null || Jwt::expired(self::peek($token))) {
            return null;
        }
        $claims = Oidc::verify($token, $this->keys($issuer));
        if ($claims === null) {
            $kid = json_decode(Jwt::unpack(explode('.', $token)[0]) ?? '', true)['kid'] ?? null;
            // A key that was added since. Looking for it at every wrong token would let a stranger make work.
            if (is_string($kid) && ! in_array($kid, array_column($this->keys($issuer), 'kid'), true) && $this->isDue($issuer, 300)) {
                $claims = Oidc::verify($token, $this->refresh($issuer));
            }
        }

        return $claims === null || $claims['iss'] !== $issuer['issuer'] || ! self::fits(self::apps($issuer), $claims) ? null : ['role' => 'authenticated'] + $claims;
    }

    /**
     * Whether a token is for one of the apps that the owner named. Without "aud" the app stands in "azp", as at Clerk,
     * or in "client_id", as in the access tokens of Cognito. An "aud" that names somebody else is never made up for by those.
     *
     * @param  list<string>  $apps
     */
    private static function fits(array $apps, array $claims): bool
    {
        if ($apps === []) {
            return true;
        }
        $for = isset($claims['aud']) ? (is_array($claims['aud']) && array_is_list($claims['aud']) ? $claims['aud'] : [$claims['aud']]) : [$claims['azp'] ?? $claims['client_id'] ?? null];

        return array_intersect($apps, array_filter($for, is_string(...))) !== [];
    }

    /** @return list<string> */
    private static function apps(array $issuer): array
    {
        return json_decode($issuer['made_for'] ?? '[]', true) ?: [];
    }

    /** Whether a token is from one of the services and has run out, so that the app gets a new one */
    public function hasRunOut(string $token): bool
    {
        return $this->issuerOf($token) !== null && Jwt::expired(self::peek($token));
    }

    // ------------------------------------------------------------------ keys

    private function keys(array $issuer): array
    {
        return json_decode((string) $issuer['jwks'], true)['keys'] ?? [];
    }

    private function isDue(array $issuer, int $seconds): bool
    {
        return strtotime(Time::zulu($issuer['resolved_at'])) < time() - $seconds;
    }

    /** The public parts of the keys that sign, and nothing else that a service may send */
    private static function good(mixed $found): array
    {
        $keys = [];
        foreach (is_array($found['keys'] ?? null) ? $found['keys'] : [] as $key) {
            $parts = is_array($key) ? ['RSA' => ['n', 'e'], 'EC' => ['crv', 'x', 'y']][is_string($key['kty'] ?? null) ? $key['kty'] : ''] ?? null : null;
            if ($parts === null || ($key['use'] ?? 'sig') !== 'sig' || ! in_array($key['alg'] ?? 'RS256', ['RS256', 'ES256'], true) || ($key['kty'] === 'EC' && ($key['crv'] ?? '') !== 'P-256')) {
                continue;
            }
            $kept = array_filter(array_intersect_key($key, array_flip([...$parts, 'kid', 'alg'])), fn ($value) => is_string($value) && $value !== '');
            if (array_diff($parts, array_keys($kept)) === []) {
                $keys[] = ['kty' => $key['kty'], 'use' => 'sig'] + $kept;
            }
        }

        return array_slice($keys, 0, self::MOST_KEYS);
    }

    private function refresh(array $issuer): array
    {
        try {
            $keys = self::good(Outside::json('GET', $issuer['jwks_url']));
        } catch (\Throwable) {
            $keys = [];
        }
        // Without an answer the keys of last time stay, and the next try waits as long as it would have
        $set = ['resolved_at' => Time::now()];
        if ($keys !== [] && $keys !== $this->keys($issuer)) {
            $set += ['jwks' => Json::encode(['keys' => $keys]), 'updated_at' => Time::now()];
        }
        $this->own->update(self::ISSUERS, ['id' => $issuer['id']], $set);

        return $keys === [] ? $this->keys($issuer) : $keys;
    }

    public function tick(): void
    {
        foreach ($this->own->all(self::ISSUERS) as $issuer) {
            if ($this->isDue($issuer, self::REFRESH_SECONDS)) {
                $this->refresh($issuer);
            }
        }
    }

    // ------------------------------------------------------------------ the dashboard

    private static function address(mixed $value, string $what): string
    {
        $value = is_string($value) ? trim($value) : '';
        $parts = parse_url($value);
        if (! preg_match('#^https?://#i', $value) || Outside::readable($value, '') || ! is_array($parts) || ($parts['host'] ?? '') === '' || isset($parts['user']) || strlen($value) > 255 || preg_match('/\s/', $value)) {
            throw new Fail(400, 'bad_input', "{$what} must be an address that starts with https://");
        }

        return $value;
    }

    private static function kind(string $issuer): string
    {
        $host = strtolower((string) parse_url($issuer, PHP_URL_HOST));

        return match (true) {
            str_starts_with($issuer, 'https://securetoken.google.com/') => 'firebase', str_ends_with($host, '.amazonaws.com') => 'awsCognito', str_ends_with($host, '.auth0.com') => 'auth0',
            str_ends_with($host, '.clerk.accounts.dev') || str_starts_with($host, 'clerk.') => 'clerk', str_ends_with($host, '.workos.com') || str_ends_with($host, '.authkit.app') => 'workos', default => 'custom',
        };
    }

    /** @return string as the database holds it */
    private static function given(mixed $apps): string
    {
        $apps = array_values(array_unique(array_filter(array_map(fn ($one) => is_string($one) ? trim($one) : $one, is_array($apps) ? $apps : [$apps]), fn ($one) => $one !== '' && $one !== null)));
        foreach ($apps as $one) {
            is_string($one) && mb_strlen($one) <= 255 && ! preg_match('/[\x00-\x1f\x7f]/', $one) || throw new Fail(400, 'bad_input', 'made_for must be a list of texts, as they stand in "aud" of the tokens');
        }
        count($apps) <= self::MOST || throw new Fail(400, 'bad_input', 'made_for takes at most '.self::MOST.' apps');

        return Json::encode($apps);
    }

    private static function read(string $url, string $what): array
    {
        try {
            $answer = Outside::json('GET', $url);
        } catch (\RuntimeException $error) {
            throw new Fail(400, 'bad_input', "Could not read {$what} at {$url}: {$error->getMessage()}");
        }

        return $answer ?? throw new Fail(400, 'bad_input', "{$url} did not answer with {$what}. Check the address.");
    }

    private function add(array $body): array
    {
        if (! empty($body['custom_jwks']) || empty($body['oidc_issuer_url'])) {
            throw new Fail(400, 'bad_input', 'Add a service by the address of its issuer. Socket reads the keys there, so they stay current when the service changes them.');
        }
        $for = self::given($body['made_for'] ?? []);
        $base = rtrim(self::address($body['oidc_issuer_url'], 'The issuer'), '/');
        $about = self::read("{$base}/.well-known/openid-configuration", 'the description of the service');
        // Tokens carry the name exactly as the service writes it, with or without a slash at the end
        $issuer = is_string($about['issuer'] ?? null) ? $about['issuer'] : '';
        if (rtrim($issuer, '/') !== $base) {
            throw new Fail(400, 'bad_input', "The service at {$base} calls itself something else, so its tokens would not match. Check the address.");
        }
        $url = self::address($about['jwks_uri'] ?? null, 'The address of its keys');
        $keys = self::good(self::read($url, 'the keys of the service'));
        if ($keys === []) {
            throw new Fail(400, 'bad_input', "{$url} lists no key that can be used here (RS256 or ES256)");
        }
        $all = $this->own->all(self::ISSUERS);
        if (array_filter($all, fn ($row) => rtrim($row['issuer'], '/') === $base) !== []) {
            throw new Fail(409, 'exists', 'This service is already added');
        }
        if (count($all) >= self::MOST) {
            throw new Fail(409, 'too_many', 'A project accepts at most '.self::MOST.' services');
        }
        $this->own->insert(self::ISSUERS, ['id' => $id = Uuid::v4(), 'type' => self::kind($issuer), 'issuer' => $issuer, 'jwks_url' => $url, 'jwks' => Json::encode(['keys' => $keys]), 'made_for' => $for]);

        return $this->own->one(self::ISSUERS, ['id' => $id]);
    }

    private function change(?string $id, array $body): array
    {
        $row = $id === null ? null : $this->own->one(self::ISSUERS, ['id' => $id]);
        $row ?? throw new Fail(404, 'not_found', 'There is no such service');
        array_key_exists('made_for', $body) || throw new Fail(400, 'bad_input', 'Only made_for can be changed. For anything else remove the service and add it again.');
        $this->own->update(self::ISSUERS, ['id' => $id], ['made_for' => self::given($body['made_for']), 'updated_at' => Time::now()]);

        return $this->own->one(self::ISSUERS, ['id' => $id]);
    }

    private function show(array $row): array
    {
        return ['id' => $row['id'], 'type' => $row['type'], 'oidc_issuer_url' => $row['issuer'], 'jwks_url' => $row['jwks_url'], 'made_for' => self::apps($row), 'resolved_jwks' => ['keys' => $this->keys($row)],
            'resolved_at' => Time::zulu($row['resolved_at']), 'inserted_at' => Time::zulu($row['inserted_at']), 'updated_at' => Time::zulu($row['updated_at'])];
    }

    public function answer(string $method, string $id, array $body): Reply
    {
        return match (true) {
            $method === 'GET' && $id === '' => Reply::json(array_map($this->show(...), $this->own->all(self::ISSUERS, [], 'inserted_at'))),
            $method === 'POST' && $id === '' => Reply::json($this->show($this->add($body)), 201),
            $method === 'PATCH' && $id !== '' => Reply::json($this->show($this->change(Uuid::normal($id), $body))),
            $method === 'DELETE' && $id !== '' => Uuid::normal($id) !== null && $this->own->delete(self::ISSUERS, ['id' => Uuid::normal($id)]) > 0 ? Reply::json(new \stdClass) : throw new Fail(404, 'not_found', 'There is no such service'),
            default => throw new Fail(405, 'method_not_allowed', 'Method not allowed'),
        };
    }
}
