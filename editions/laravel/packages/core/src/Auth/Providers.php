<?php

namespace Socket\Core\Auth;

use Socket\Core\Fail;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Oidc;

/** Sign-in with an account somewhere else: Google, GitHub and the others, and providers of the owner's own. */
final class Providers
{
    /** authorize, token, user (or null to read the identity token), scopes, and extra parameters */
    private const KNOWN = [
        'apple' => ['https://appleid.apple.com/auth/authorize', 'https://appleid.apple.com/auth/token', null, 'email name', ['response_mode' => 'form_post'], 'jwks' => 'https://appleid.apple.com/auth/keys', 'issuer' => 'https://appleid.apple.com'],
        'azure' => ['{url}/oauth2/v2.0/authorize', '{url}/oauth2/v2.0/token', 'https://graph.microsoft.com/oidc/userinfo', 'openid email profile', [], 'url' => 'https://login.microsoftonline.com/common', 'jwks' => '{url}/discovery/v2.0/keys'],
        'bitbucket' => ['https://bitbucket.org/site/oauth2/authorize', 'https://bitbucket.org/site/oauth2/access_token', 'https://api.bitbucket.org/2.0/user', 'account email', []],
        'discord' => ['https://discord.com/api/oauth2/authorize', 'https://discord.com/api/oauth2/token', 'https://discord.com/api/users/@me', 'email identify', []],
        'facebook' => ['https://www.facebook.com/v21.0/dialog/oauth', 'https://graph.facebook.com/v21.0/oauth/access_token', 'https://graph.facebook.com/me?fields=email,first_name,last_name,name,picture', 'email', []],
        'figma' => ['https://www.figma.com/oauth', 'https://api.figma.com/v1/oauth/token', 'https://api.figma.com/v1/me', 'current_user:read', []],
        'github' => ['https://github.com/login/oauth/authorize', 'https://github.com/login/oauth/access_token', 'https://api.github.com/user', 'user:email', []],
        'gitlab' => ['{url}/oauth/authorize', '{url}/oauth/token', '{url}/api/v4/user', 'read_user', [], 'url' => 'https://gitlab.com'],
        'google' => ['https://accounts.google.com/o/oauth2/v2/auth', 'https://oauth2.googleapis.com/token', 'https://openidconnect.googleapis.com/v1/userinfo', 'openid email profile', [], 'jwks' => 'https://www.googleapis.com/oauth2/v3/certs', 'issuer' => 'https://accounts.google.com'],
        'kakao' => ['https://kauth.kakao.com/oauth/authorize', 'https://kauth.kakao.com/oauth/token', 'https://kapi.kakao.com/v2/user/me', 'account_email profile_image profile_nickname', []],
        'keycloak' => ['{url}/protocol/openid-connect/auth', '{url}/protocol/openid-connect/token', '{url}/protocol/openid-connect/userinfo', 'openid profile email', [], 'url' => '', 'jwks' => '{url}/protocol/openid-connect/certs'],
        'linkedin_oidc' => ['https://www.linkedin.com/oauth/v2/authorization', 'https://www.linkedin.com/oauth/v2/accessToken', 'https://api.linkedin.com/v2/userinfo', 'openid email profile', []],
        'notion' => ['https://api.notion.com/v1/oauth/authorize', 'https://api.notion.com/v1/oauth/token', 'https://api.notion.com/v1/users/me', '', ['owner' => 'user']],
        'slack_oidc' => ['https://slack.com/openid/connect/authorize', 'https://slack.com/api/openid.connect.token', 'https://slack.com/api/openid.connect.userInfo', 'openid email profile', []],
        'spotify' => ['https://accounts.spotify.com/authorize', 'https://accounts.spotify.com/api/token', 'https://api.spotify.com/v1/me', 'user-read-email', []],
        'twitch' => ['https://id.twitch.tv/oauth2/authorize', 'https://id.twitch.tv/oauth2/token', 'https://api.twitch.tv/helix/users', 'user:read:email', []],
        'x' => ['https://x.com/i/oauth2/authorize', 'https://api.x.com/2/oauth2/token', 'https://api.x.com/2/users/me?user.fields=profile_image_url,confirmed_email', 'users.read tweet.read users.email offline.access', []],
        'workos' => ['https://api.workos.com/sso/authorize', 'https://api.workos.com/sso/token', 'https://api.workos.com/sso/profile', '', []],
        'zoom' => ['https://zoom.us/oauth/authorize', 'https://zoom.us/oauth/token', 'https://api.zoom.us/v2/users/me', '', []],
    ];

    /** The names that settings, the dashboard and /settings know, in their order */
    public const NAMES = ['anonymous_users', 'apple', 'azure', 'bitbucket', 'discord', 'facebook', 'figma', 'fly', 'github', 'gitlab', 'google', 'kakao', 'keycloak', 'linkedin', 'linkedin_oidc', 'notion', 'slack', 'slack_oidc', 'snapchat', 'spotify', 'twitch', 'twitter', 'x', 'workos', 'zoom', 'email', 'phone'];

    public function __construct(private Settings $settings, private array $custom) {}

    public function isOn(string $name): bool
    {
        return isset(self::KNOWN[$name]) && $this->settings->on('EXTERNAL_'.strtoupper($name).'_ENABLED') && (string) $this->settings->get('EXTERNAL_'.strtoupper($name).'_CLIENT_ID') !== '';
    }

    /** @return array{authorize:string,token:string,user:?string,scopes:string,extra:array,client_id:string,secret:string,pkce:bool,jwks:?string,issuer:?string,mapping:array,emailOptional:bool,ids:list<string>,skipNonce:bool} */
    public function get(string $name): array
    {
        $off = new Fail(400, 'validation_failed', "Unsupported provider: provider is not enabled");
        if (str_starts_with($name, 'custom:')) {
            foreach ($this->custom as $own) {
                if ($own['identifier'] !== $name || ! ($own['enabled'] ?? true)) {
                    continue;
                }
                $found = [];
                if (($own['provider_type'] ?? '') === 'oidc') {
                    $found = Outside::json('GET', ($own['discovery_url'] ?? '') ?: rtrim((string) $own['issuer'], '/').'/.well-known/openid-configuration') ?? throw new Fail(502, 'unexpected_failure', 'The sign-in provider could not be reached');
                    if (rtrim((string) ($found['issuer'] ?? ''), '/') !== rtrim((string) $own['issuer'], '/')) {
                        throw new Fail(500, 'unexpected_failure', 'The sign-in provider names another issuer than its settings do');
                    }
                }

                return [
                    'authorize' => (string) (($own['authorization_url'] ?? '') ?: ($found['authorization_endpoint'] ?? '')), 'token' => (string) (($own['token_url'] ?? '') ?: ($found['token_endpoint'] ?? '')),
                    'user' => (($own['userinfo_url'] ?? '') ?: ($found['userinfo_endpoint'] ?? '')) ?: null, 'scopes' => implode(' ', $own['scopes'] ?? []) ?: ($found === [] ? '' : 'openid email profile'),
                    'extra' => $own['authorization_params'] ?? [], 'client_id' => $own['client_id'], 'secret' => (string) ($own['client_secret'] ?? ''), 'pkce' => (bool) ($own['pkce_enabled'] ?? true),
                    'jwks' => (($own['jwks_uri'] ?? '') ?: ($found['jwks_uri'] ?? '')) ?: null, 'issuer' => $own['issuer'] ?? null, 'mapping' => $own['attribute_mapping'] ?? [],
                    'emailOptional' => (bool) ($own['email_optional'] ?? false), 'ids' => [$own['client_id'], ...($own['acceptable_client_ids'] ?? [])], 'skipNonce' => (bool) ($own['skip_nonce_check'] ?? false),
                ];
            }
            throw $off;
        }
        if (! $this->isOn($name)) {
            throw $off;
        }
        $known = self::KNOWN[$name];
        $key = 'EXTERNAL_'.strtoupper($name);
        $url = rtrim((string) ($this->settings->get("{$key}_URL") ?: ($known['url'] ?? '')), '/');
        $fill = fn (?string $text) => $text === null ? null : str_replace('{url}', $url, $text);
        $ids = preg_split('/[\s,]+/', (string) $this->settings->get("{$key}_CLIENT_ID"), -1, PREG_SPLIT_NO_EMPTY);

        return [
            'authorize' => $fill($known[0]), 'token' => $fill($known[1]), 'user' => $fill($known[2]), 'scopes' => $known[3], 'extra' => $known[4],
            'client_id' => $ids[0], 'secret' => (string) $this->settings->get("{$key}_SECRET"), 'pkce' => in_array($name, ['x', 'google', 'gitlab', 'azure', 'keycloak', 'discord', 'spotify', 'zoom'], true),
            'jwks' => $fill($known['jwks'] ?? null), 'issuer' => $name === 'azure' || $name === 'keycloak' ? null : ($known['issuer'] ?? null), 'mapping' => [],
            'emailOptional' => $this->settings->on("{$key}_EMAIL_OPTIONAL"), 'ids' => $ids, 'skipNonce' => $this->settings->on("{$key}_SKIP_NONCE_CHECK"),
        ];
    }

    /** @return array{0:string,1:string} the address to send the browser to, and the verifier to keep */
    public function start(string $name, string $state, string $callback, array $query): array
    {
        $provider = $this->get($name);
        $verifier = '';
        $scopes = array_unique(array_filter([...explode(' ', $provider['scopes']), ...explode(' ', (string) ($query['scopes'] ?? ''))]));
        $params = ['client_id' => $provider['client_id'], 'redirect_uri' => $callback, 'response_type' => 'code', 'state' => $state] + ($scopes === [] ? [] : ['scope' => implode(' ', $scopes)]) + $provider['extra'];
        if ($provider['pkce']) {
            $verifier = Sessions::random(64);
            $params['code_challenge'] = \Socket\Core\Support\Jwt::pack(hash('sha256', $verifier, true));
            $params['code_challenge_method'] = 'S256';
        }
        // An app may add parameters of the provider's own, but not change these
        $own = array_diff_key($query, array_flip(['provider', 'scopes', 'redirect_to', 'code_challenge', 'code_challenge_method', 'apikey', 'skip_http_redirect', 'flow_type']));

        return [$provider['authorize'].(str_contains($provider['authorize'], '?') ? '&' : '?').http_build_query($params + $own), $verifier];
    }

    /** @return array{id:string,data:array,token:?string,refresh:?string} */
    public function finish(string $name, string $code, string $verifier, string $callback, array $posted): array
    {
        $provider = $this->get($name);
        $failed = fn (string $why) => new Fail(500, 'unexpected_failure', $why);
        $form = array_filter(['grant_type' => 'authorization_code', 'code' => $code, 'redirect_uri' => $callback, 'client_id' => $provider['client_id'], 'client_secret' => $provider['secret'], 'code_verifier' => $verifier], fn ($value) => $value !== '');
        $headers = ['content-type' => 'application/x-www-form-urlencoded'];
        if (in_array($name, ['notion', 'x', 'figma', 'zoom', 'bitbucket'], true)) {
            $headers['authorization'] = 'Basic '.base64_encode(rawurlencode($provider['client_id']).':'.rawurlencode($provider['secret']));
        }
        $tokens = Outside::json('POST', $provider['token'], $headers, http_build_query($form));
        if (! is_string($tokens['access_token'] ?? null)) {
            throw $failed('Unable to exchange external code');
        }
        $claims = null;
        if ($provider['user'] === null) {
            $claims = isset($tokens['id_token']) ? $this->claims($name, (string) $tokens['id_token']) : null;
            $user = json_decode((string) ($posted['user'] ?? ''), true);
            if ($claims !== null && isset($user['name'])) {
                $claims['name'] = trim(($user['name']['firstName'] ?? '').' '.($user['name']['lastName'] ?? ''));
            }
        } else {
            $claims = Outside::json('GET', $provider['user'], ['authorization' => "Bearer {$tokens['access_token']}"] + ($name === 'twitch' ? ['client-id' => $provider['client_id']] : []) + ($name === 'notion' ? ['notion-version' => '2022-06-28'] : []));
        }
        if ($claims === null) {
            throw $failed('Error getting user profile from external provider');
        }
        if ($name === 'github' || $name === 'bitbucket') {
            $address = $name === 'github' ? 'https://api.github.com/user/emails' : 'https://api.bitbucket.org/2.0/user/emails';
            $mails = Outside::json('GET', $address, ['authorization' => "Bearer {$tokens['access_token']}"]) ?? [];
            // Only an address the provider has checked says who somebody is
            unset($claims['email']);
            foreach ($mails['values'] ?? $mails as $mail) {
                if (($mail['primary'] ?? $mail['is_primary'] ?? false) && ($mail['verified'] ?? $mail['is_confirmed'] ?? false)) {
                    $claims['email'] = $mail['email'];
                    $claims['email_verified'] = true;
                }
            }
        }

        return $this->read($name, $claims, $provider) + ['token' => $tokens['access_token'], 'refresh' => $tokens['refresh_token'] ?? null];
    }

    /** The claims of an identity token, when it is for this project */
    private function claims(string $name, string $token): ?array
    {
        $provider = $this->get($name);
        if ($provider['jwks'] === null) {
            return null;
        }
        $keys = Outside::json('GET', $provider['jwks'])['keys'] ?? [];
        $claims = Oidc::verify($token, $keys);
        if ($claims === null) {
            return null;
        }
        $for = is_array($claims['aud'] ?? null) ? $claims['aud'] : [$claims['aud'] ?? ''];
        if (array_intersect($for, $provider['ids']) === []) {
            return null;
        }
        $issuer = (string) ($claims['iss'] ?? '');
        $right = match (true) {
            $name === 'google' => in_array($issuer, ['https://accounts.google.com', 'accounts.google.com'], true),
            $name === 'azure' => (bool) preg_match('#^https://login\.microsoftonline\.com/[0-9a-f-]{36}/v2\.0$#', $issuer),
            $name === 'keycloak' => rtrim($issuer, '/') === rtrim((string) $this->settings->get('EXTERNAL_KEYCLOAK_URL'), '/'),
            default => $provider['issuer'] !== null && rtrim($issuer, '/') === rtrim($provider['issuer'], '/'),
        };

        return $right ? $claims : null;
    }

    /** Sign-in with an identity token that an app on a phone already has */
    public function fromToken(string $name, string $token, ?string $nonce): array
    {
        $bad = new Fail(400, 'bad_jwt', 'Bad ID token');
        $claims = $this->claims($name, $token) ?? throw $bad;
        $provider = $this->get($name);
        if (! $provider['skipNonce']) {
            $has = (string) ($claims['nonce'] ?? '');
            if (($has !== '') !== (($nonce ?? '') !== '')) {
                throw new Fail(400, 'validation_failed', 'Passed nonce and nonce in id_token should either both exist or not.');
            }
            if ($has !== '' && ! hash_equals($has, hash('sha256', (string) $nonce)) && ! hash_equals($has, (string) $nonce)) {
                throw new Fail(400, 'validation_failed', 'Nonces mismatch');
            }
        }

        return $this->read($name, $claims, $provider);
    }

    /** What providers call things, brought to one set of names. @return array{id:string,data:array} */
    private function read(string $name, array $claims, array $provider): array
    {
        $claims = match ($name) {
            'twitch' => $claims['data'][0] ?? [], 'x' => $claims['data'] ?? [], 'notion' => ($claims['bot']['owner']['user'] ?? []) + ['email' => $claims['bot']['owner']['user']['person']['email'] ?? null],
            'kakao' => ['id' => $claims['id'] ?? '', 'email' => $claims['kakao_account']['email'] ?? null, 'email_verified' => ($claims['kakao_account']['is_email_verified'] ?? false) && ($claims['kakao_account']['is_email_valid'] ?? false), 'name' => $claims['kakao_account']['profile']['nickname'] ?? null, 'picture' => $claims['kakao_account']['profile']['profile_image_url'] ?? null],
            default => $claims,
        };
        foreach ($provider['mapping'] as $ours => $theirs) {
            if (is_string($theirs) && isset($claims[$theirs])) {
                $claims[$ours] = $claims[$theirs];
            }
        }
        $id = (string) ($claims['sub'] ?? $claims['id'] ?? $claims['uuid'] ?? '');
        if ($id === '') {
            throw new Fail(500, 'unexpected_failure', 'Error getting user profile from external provider');
        }
        $email = $claims['email'] ?? $claims['confirmed_email'] ?? null;
        $picture = $claims['picture'] ?? $claims['avatar_url'] ?? $claims['profile_image_url'] ?? $claims['img_url'] ?? $claims['images'][0]['url'] ?? null;
        $picture = is_array($picture) ? ($picture['data']['url'] ?? null) : $picture;
        if ($name === 'discord' && isset($claims['avatar'])) {
            $picture = "https://cdn.discordapp.com/avatars/{$id}/{$claims['avatar']}.png";
        }
        // These hand out only addresses they have checked, without saying so. Azure is not one of them.
        $verified = filter_var($claims['email_verified'] ?? $claims['verified'] ?? $claims['verified_email'] ?? in_array($name, ['facebook', 'figma', 'gitlab', 'notion', 'spotify', 'twitch', 'x', 'zoom', 'workos'], true), FILTER_VALIDATE_BOOL);
        if ($name === 'azure') {
            $verified = filter_var($claims['xms_edov'] ?? false, FILTER_VALIDATE_BOOL);
        }
        $full = $claims['name'] ?? $claims['display_name'] ?? $claims['global_name'] ?? (trim(($claims['first_name'] ?? '').' '.($claims['last_name'] ?? '')) ?: null);

        return ['id' => $id, 'emailOptional' => $provider['emailOptional'], 'data' => array_filter([
            'sub' => $id, 'provider_id' => $id, 'iss' => $provider['issuer'] ?? $provider['authorize'], 'email' => is_string($email) && $email !== '' ? mb_strtolower($email) : null, 'email_verified' => $verified, 'phone_verified' => false,
            'name' => $full, 'full_name' => $full, 'avatar_url' => $picture, 'picture' => $picture,
            'user_name' => $claims['login'] ?? $claims['username'] ?? $claims['handle'] ?? null, 'preferred_username' => $claims['login'] ?? $claims['preferred_username'] ?? $claims['username'] ?? null,
        ], fn ($value) => $value !== null)];
    }
}
