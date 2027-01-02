<?php

namespace App\Dashboard;

use App\Socket\Address;
use App\Socket\Install;
use App\Socket\Projects;
use App\Socket\Sessions;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Jwt;
use Socket\Core\Support\Oidc;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Seal;
use Symfony\Component\HttpFoundation\Cookie;

/**
 * Signs people in to the dashboard with the account of their company, over OpenID Connect. An owner names the one
 * provider, and which role an address of which mail domain gets. Logins with a password go on working whatever is
 * set here, so a provider never locks anybody out.
 *
 * A login belongs to one account over there, by the number that the provider gives it. An address can change hands.
 *
 * All of it is in the settings file with the other logins, out of reach of SQL, tokens and backups.
 */
final class Company
{
    public const PATH = '/self-hosted/company-sign-in';

    private const COOKIE = 'socket_company_sign_in';

    /** Seconds that somebody has for signing in over there */
    private const LASTS = 600;

    /** What a rule may give. More comes by invitation only. */
    private const ROLES = ['read_only' => Who::READ_ONLY, 'developer' => Who::DEVELOPER];

    private const MICROSOFT = 'login.microsoftonline.com';

    private const MOST_RULES = 50;

    /** @var list<Cookie> */
    public array $cookies = [];

    /** Who signed in with this request */
    public ?string $signedIn = null;

    /** What the activity log says about it @var ?array{0:string,1:array<string,string>} */
    public ?array $named = null;

    public function __construct(private Install $install, private Projects $projects, private Accounts $accounts, private Sessions $sessions) {}

    private function first(): Project
    {
        return $this->projects->find('default');
    }

    /** @return array{provider?:array<string,?string>,rules?:list<array<string,string>>,removed?:list<string>,gone?:array<string,string>,waiting?:array<string,array<string,string>>,owners?:bool} */
    private function kept(): array
    {
        return $this->install->get('company', []);
    }

    private static function bad(string $why, int $status = 400): Fail
    {
        return new Fail($status, 'bad_input', $why);
    }

    // ------------------------------------------------------------------ what an owner sets

    public function manage(string $method, string $path, array $body, Who $who): ?Reply
    {
        if ($who->role !== Who::OWNER) {
            throw new Fail(403, 'forbidden', 'Only an owner can change company sign-in');
        }
        $domain = strtolower(ltrim($this->text($body, 'domain'), '@'));

        return match (true) {
            $path === '' && $method === 'GET' => $this->status(),
            $path === '' && $method === 'POST' && ($body['action'] ?? null) === 'connect' => $this->connect($body),
            $path === '' && $method === 'POST' && ($body['action'] ?? null) === 'domain-rule' => $this->addRule($domain, $body),
            $path === '' && $method === 'POST' && ($body['action'] ?? null) === 'owner-logins' => $this->forOwners($body['allow'] ?? null),
            $path === '' && $method === 'POST' && in_array($body['action'] ?? null, ['let-in', 'turn-away'], true) => $this->settle($this->text($body, 'login'), $this->text($body, 'account'), $body['action'] === 'let-in'),
            $path === '' && $method === 'POST' => throw self::bad('Unknown action'),
            $path === '' && $method === 'DELETE' && ($body['action'] ?? null) === 'domain-rule' => $this->removeRule($domain),
            $path === '' && $method === 'DELETE' => $this->disconnect(),
            $path === '/test' && $method === 'POST' => $this->try(),
            default => null,
        };
    }

    private function text(array $from, string $name): string
    {
        return is_string($from[$name] ?? null) ? trim($from[$name]) : '';
    }

    /** Never the secret */
    private function status(): Reply
    {
        $kept = $this->kept();
        $provider = $kept['provider'] ?? null;

        return Reply::json([
            'configured' => $provider !== null, 'issuer' => $provider['issuer'] ?? null, 'clientId' => $provider['client_id'] ?? null, 'orgClaim' => $provider['org_claim'] ?? null,
            'needsOrg' => isset($provider['org_claim']), 'domainRules' => $kept['rules'] ?? [], 'callbackUrl' => $this->callback(), 'ownerLogins' => self::opens(Who::OWNER, $kept),
            'waiting' => array_values(array_map(fn ($one, $id) => ['login' => (string) $id, 'email' => $one['email'], 'name' => $one['name'], 'account' => self::mark($one['issuer'], $one['sub']), 'at' => $one['at']], $kept['waiting'] ?? [], array_keys($kept['waiting'] ?? []))),
        ], 200, ['cache-control' => 'no-store']);
    }

    private function callback(): string
    {
        return rtrim((string) $this->install->get('url'), '/').'/api'.self::PATH.'/callback';
    }

    private function change(callable $change): void
    {
        $this->install->change(function (array $config) use ($change) {
            $config['company'] = $change($config['company'] ?? []);

            return $config;
        });
    }

    private function address(mixed $value, string $what): string
    {
        $value = is_string($value) ? trim($value) : '';
        $home = (string) $this->install->get('url');
        if (strlen($value) > 500 || ! preg_match('#^https?://#i', $value) || Outside::readable($value, '')) {
            throw self::bad("{$what} must be an address that starts with https://");
        }
        if (($wrong = Outside::wrong($value, $home)) !== null) {
            throw self::bad("{$what} can't be used: {$wrong}");
        }
        // Whoever makes an account in one of the apps here would be vouched for by this server itself
        $host = fn (string $url) => strtolower((string) parse_url($url, PHP_URL_HOST)).':'.(parse_url($url, PHP_URL_PORT) ?? '');
        if ($host($value) === $host($home)) {
            throw self::bad("{$what} is this Socket itself. Name the provider of your company.");
        }

        return $value;
    }

    /** What the provider says about itself @return array<string,?string> */
    private function discover(string $issuer): array
    {
        $issuer = rtrim((string) preg_replace('#/\.well-known/openid-configuration/?$#', '', $issuer), '/');
        $issuer = $this->address($issuer, 'The issuer');
        $host = strtolower((string) parse_url($issuer, PHP_URL_HOST));
        if (parse_url($issuer, PHP_URL_QUERY) !== null || parse_url($issuer, PHP_URL_FRAGMENT) !== null) {
            throw self::bad('The issuer is an address without ? and #');
        }
        if ($host === self::MICROSOFT && preg_match('#^/(common|organizations|consumers)(/|$)#i', (string) parse_url($issuer, PHP_URL_PATH))) {
            throw self::bad('This address lets in everybody with a Microsoft account. Use the one of your own company, like https://'.self::MICROSOFT.'/<tenant ID>/v2.0');
        }
        $about = Outside::json('GET', "{$issuer}/.well-known/openid-configuration") ?? throw self::bad('The provider could not be reached at that issuer. Check the address.', 502);
        // Tokens carry the name exactly as the provider writes it, with or without a slash at the end
        $name = is_string($about['issuer'] ?? null) ? $about['issuer'] : '';
        if (rtrim($name, '/') !== $issuer) {
            throw self::bad('The provider named a different issuer than the one given.');
        }
        $ways = $about['token_endpoint_auth_methods_supported'] ?? ['client_secret_basic'];

        return [
            'issuer' => $name,
            'authorize' => $this->address($about['authorization_endpoint'] ?? null, 'The page of the provider'),
            'token' => $this->address($about['token_endpoint'] ?? null, 'The address for tokens'),
            'jwks' => $this->address($about['jwks_uri'] ?? null, 'The address of the keys'),
            'userinfo' => isset($about['userinfo_endpoint']) ? $this->address($about['userinfo_endpoint'], 'The address for profiles') : null,
            'auth' => is_array($ways) && ! in_array('client_secret_basic', $ways, true) && in_array('client_secret_post', $ways, true) ? 'post' : 'basic',
            // Anybody can have an account there, so a mail domain alone doesn't say that somebody belongs to the company
            'org_claim' => $host === 'accounts.google.com' ? 'hd' : null,
        ];
    }

    /** @return list<array> the keys that sign, as they are now. Keys change, and a sign-in is rare enough to ask each time. */
    private function keys(string $url): array
    {
        $found = Outside::json('GET', $url)['keys'] ?? null;

        return array_values(array_filter(is_array($found) ? $found : [], fn ($key) => is_array($key) && in_array($key['kty'] ?? '', ['RSA', 'EC'], true) && ($key['use'] ?? 'sig') === 'sig'));
    }

    private function connect(array $body): Reply
    {
        [$id, $secret] = [$this->text($body, 'clientId'), $this->text($body, 'clientSecret')];
        if ($id === '' || strlen($id) > 500) {
            throw self::bad('Enter the client id from the provider.');
        }
        if (strlen($secret) < 8 || strlen($secret) > 2000) {
            throw self::bad('Enter the client secret from the provider.');
        }
        $provider = array_filter($this->discover($this->text($body, 'issuer')), fn ($value) => $value !== null);
        if ($this->keys($provider['jwks']) === []) {
            throw self::bad('The provider lists no key that can be used here (RS256 or ES256).', 502);
        }
        $provider += ['client_id' => $id, 'client_secret' => Seal::close($this->first(), 'company sign-in', $secret)];
        $this->install->change(function (array $config) use ($provider) {
            $now = $config['company'] ?? [];
            // With another provider the same rule would mean something else
            $same = ($now['provider']['issuer'] ?? null) === $provider['issuer'];
            if (! $same && self::opens(Who::OWNER, $now)) {
                self::nobodyLeftOut($config);
            }
            $config['company'] = ['provider' => $provider, 'rules' => $same ? $now['rules'] ?? [] : [], 'owners' => $same && ($now['owners'] ?? false), 'waiting' => $same ? $now['waiting'] ?? [] : []] + $now;

            return $config;
        });
        $this->named = ['company_sign_in.connect', ['issuer' => $provider['issuer']]];

        return $this->status();
    }

    private function disconnect(): Reply
    {
        $this->change(fn (array $now) => array_diff_key($now, ['provider' => 1, 'rules' => 1, 'owners' => 1, 'waiting' => 1]));
        // Nobody vouches any more for those who have no password of their own
        foreach ($this->accounts->all() as $person) {
            if (($person['password'] ?? null) === null) {
                $this->sessions->stopAll($person['id']);
            }
        }
        $this->named = ['company_sign_in.removed', []];

        return $this->status();
    }

    /** Owners and administrators sign in with their password, until an owner lets the provider open their logins too. @param array<string,mixed> $company */
    public static function opens(int $role, array $company): bool
    {
        return $role > Who::ADMINISTRATOR || ($company['owners'] ?? false) === true;
    }

    /** @param array<string,mixed> $config */
    private static function nobodyLeftOut(array $config): void
    {
        $alone = array_filter($config['users'] ?? [], fn ($person) => $person['role'] <= Who::ADMINISTRATOR && $person['password'] === null);
        if ($alone !== []) {
            throw self::bad('These owners and administrators have no password and could not sign in any more: '.implode(', ', array_column($alone, 'email')).'. Give them another role on the Team page first, or remove them and invite them again.', 409);
        }
    }

    private function forOwners(mixed $allow): Reply
    {
        if (! is_bool($allow)) {
            throw self::bad('allow must be true or false');
        }
        $this->install->change(function (array $config) use ($allow) {
            isset($config['company']['provider']) || throw self::bad('Connect a provider first.');
            if (! $allow) {
                self::nobodyLeftOut($config);
            }
            $config['company']['owners'] = $allow;

            return $config;
        });
        $this->named = [$allow ? 'company_sign_in.owners_on' : 'company_sign_in.owners_off', []];

        return $this->status();
    }

    /** An account over there, without writing down who it is */
    private static function mark(string $issuer, string $sub): string
    {
        return hash('sha256', "{$issuer}\n{$sub}");
    }

    /** Another account at the provider has the address of a login now. Only an owner knows whether that is the same person. */
    private function settle(string $id, string $account, bool $in): Reply
    {
        $email = '';
        $this->install->change(function (array $config) use ($id, $account, $in, &$email) {
            $one = $config['company']['waiting'][$id] ?? null;
            // The page may be old, and somebody else may wait by now
            if ($one === null || ! hash_equals(self::mark($one['issuer'], $one['sub']), $account)) {
                throw self::bad('Nobody waits with this account any more. Load the page again.', 409);
            }
            unset($config['company']['waiting'][$id]);
            $email = $one['email'];
            if ($in && isset($config['users'][$id])) {
                if (self::holder($config, $one['issuer'], $one['sub']) !== null) {
                    throw self::bad('This account opens another login by now.', 409);
                }
                $config['users'][$id]['company'] = [$one['issuer'] => $one['sub']] + ($config['users'][$id]['company'] ?? []);
                unset($config['company']['gone'][$account]);
            }

            return $config;
        });
        // Whoever had the login before is not the one that it belongs to now
        $in && $this->sessions->stopAll($id);
        $this->named = [$in ? 'company_sign_in.let_in' : 'company_sign_in.turned_away', ['member' => $email]];

        return $this->status();
    }

    /** The login that this account opens @param array<string,mixed> $config */
    private static function holder(array $config, string $issuer, string $sub): ?string
    {
        foreach ($config['users'] ?? [] as $id => $person) {
            if (($person['company'][$issuer] ?? null) === $sub) {
                return (string) $id;
            }
        }

        return null;
    }

    private function addRule(string $domain, array $body): Reply
    {
        $provider = $this->kept()['provider'] ?? throw self::bad('Connect a provider before adding a domain rule.');
        if (strlen($domain) > 253 || ! preg_match('/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/D', $domain)) {
            throw self::bad('Enter a domain like acme.com.');
        }
        $role = $this->text($body, 'role');
        if (! isset(self::ROLES[$role])) {
            throw self::bad('A domain rule can grant the Read-only or Developer role only. Higher roles are given by invitation.');
        }
        $org = mb_substr($this->text($body, 'org'), 0, 200);
        if (isset($provider['org_claim']) !== ($org !== '')) {
            throw self::bad($org === '' ? 'This provider lets anyone sign up, so the rule must also name the organization it checks.' : 'This provider does not need an organization on a domain rule.');
        }
        $this->change(function (array $now) use ($domain, $role, $org) {
            $rules = array_values(array_filter($now['rules'] ?? [], fn ($rule) => $rule['domain'] !== $domain));
            count($rules) < self::MOST_RULES || throw self::bad('There are at most '.self::MOST_RULES.' rules');

            return ['rules' => [...$rules, ['domain' => $domain, 'role' => $role] + ($org === '' ? [] : ['org' => $org])]] + $now;
        });
        $this->named = ['company_sign_in.domain_rule', ['domain' => $domain, 'role' => $role]];

        return $this->status();
    }

    private function removeRule(string $domain): Reply
    {
        $this->change(fn (array $now) => ['rules' => array_values(array_filter($now['rules'] ?? [], fn ($rule) => $rule['domain'] !== $domain))] + $now);
        $this->named = ['company_sign_in.domain_rule_removed', ['domain' => $domain]];

        return $this->status();
    }

    /** Asks the provider afresh. It changes nothing. */
    private function try(): Reply
    {
        $provider = $this->kept()['provider'] ?? throw self::bad('Connect a provider first, then test it.');
        $found = $this->discover($provider['issuer']);
        $keys = $this->keys($found['jwks']);
        if ($keys === []) {
            throw self::bad('The provider answers, but lists no key that can be used here.', 502);
        }
        $this->named = ['company_sign_in.tested', []];

        return Reply::json(['ok' => true, 'issuer' => $found['issuer'], 'authorizationEndpoint' => $found['authorize'], 'tokenEndpoint' => $found['token'], 'jwksUri' => $found['jwks'], 'keyCount' => count($keys)]);
    }

    // ------------------------------------------------------------------ the way there and back, before anybody is signed in

    public function visit(string $method, string $step): Reply
    {
        if ($method !== 'GET') {
            throw new Fail(405, 'method_not_allowed', "Method {$method} Not Allowed");
        }
        $provider = $this->kept()['provider'] ?? null;
        if ($step === 'available') {
            return Reply::json(['available' => $provider !== null], 200, ['cache-control' => 'no-store']);
        }

        return $step === 'start' ? $this->start($provider) : $this->back($provider);
    }

    private static function to(string $address): Reply
    {
        return new Reply(302, '', ['location' => $address, 'cache-control' => 'no-store', 'referrer-policy' => 'no-referrer']);
    }

    private function page(string $error): Reply
    {
        return self::to(rtrim((string) $this->install->get('url'), '/')."/sign-in?company_error={$error}");
    }

    /** Only a page of this dashboard, so that the way back leads nowhere else */
    private static function local(mixed $path): string
    {
        return is_string($path) && strlen($path) < 2000 && preg_match('#^/(?![/\\\\])[^\\\\\x00-\x20]*$#D', $path) ? $path : '/';
    }

    private function cookie(string $value, int $until): Cookie
    {
        return Cookie::create(self::COOKIE, $value, $until, Address::base().'/api'.self::PATH, null, Address::secure(), true, false, Cookie::SAMESITE_LAX);
    }

    private function cookieKey(): string
    {
        return hash_hmac('sha256', 'company sign-in', (string) $this->install->get('app_key'), true);
    }

    private static function random(): string
    {
        return Jwt::pack(random_bytes(32));
    }

    /** Anybody may come here. Nothing is given before the provider's answer was checked. */
    private function start(?array $provider): Reply
    {
        if ($provider === null) {
            return $this->page('not_configured');
        }
        $home = rtrim((string) $this->install->get('url'), '/');
        $host = (string) parse_url($home, PHP_URL_HOST);
        if (! str_starts_with($home, 'https://') && ! in_array($host, ['localhost', '127.0.0.1', '[::1]'], true)) {
            return $this->page('insecure');
        }
        $to = self::local($_GET['returnTo'] ?? null);
        // The provider sends people back to one address, and the cookie has to be there
        if (Address::seen() !== $home && ! isset($_GET['again'])) {
            return self::to("{$home}/api".self::PATH.'/start?again=1&returnTo='.rawurlencode($to));
        }
        [$state, $nonce, $verifier] = [self::random(), self::random(), self::random()];
        $this->cookies[] = $this->cookie(Jwt::sign(['exp' => time() + self::LASTS, 'state' => $state, 'nonce' => $nonce, 'verifier' => $verifier, 'to' => $to, 'issuer' => $provider['issuer']], $this->cookieKey()), time() + self::LASTS);

        return self::to($provider['authorize'].(str_contains($provider['authorize'], '?') ? '&' : '?').http_build_query([
            'response_type' => 'code', 'client_id' => $provider['client_id'], 'redirect_uri' => $this->callback(), 'scope' => 'openid email profile', 'state' => $state, 'nonce' => $nonce,
            'code_challenge' => Jwt::pack(hash('sha256', $verifier, true)), 'code_challenge_method' => 'S256',
        ], '', '&', PHP_QUERY_RFC3986));
    }

    private function back(?array $provider): Reply
    {
        $this->cookies[] = $this->cookie('', 1);
        $sent = $_COOKIE[self::COOKIE] ?? null;
        $asked = is_string($sent) ? Jwt::read($sent, $this->cookieKey()) : null;
        $state = $_GET['state'] ?? null;
        // Without this cookie nobody here began the sign-in. It is no line in the log either: anybody can call this address.
        if ($provider === null || $asked === null || ($asked['exp'] ?? 0) < time() || ! is_string($state) || ! hash_equals($asked['state'], $state) || $asked['issuer'] !== $provider['issuer']) {
            return $this->page('failed');
        }
        $limits = $this->accounts->limits($this->first());
        try {
            // A count of its own, so that whoever fails here locks nobody out of signing in with a password
            $limits->check('dashboard-company', Address::ip(), 20);
            $code = $_GET['code'] ?? null;
            if (! is_string($code) || $code === '') {
                throw new Fail(401, 'failed', 'The provider sent nobody back');
            }
            $claims = $this->claims($provider, $code, $asked);
            [$email, $role, $names] = $this->whoIs($claims, $provider);
            // Microsoft gives every app another "sub" for the same person, and its "oid" stays when the app is registered anew
            $sub = self::isMicrosoft($provider) && is_string($claims['oid'] ?? null) && $claims['oid'] !== '' ? $claims['oid'] : $claims['sub'];
            $id = $this->join($email, $role, $names, $provider['issuer'], $sub);
        } catch (Fail $fail) {
            $limits->hit('dashboard-company', Address::ip(), 900);
            $this->named = ['sign_in.failed', ['via' => 'company', 'why' => $fail->getMessage()]];

            return $this->page(in_array($fail->errorCode, ['two_step', 'owner', 'other_account', 'not_allowed'], true) ? $fail->errorCode : 'failed');
        }
        $this->cookies[] = $this->sessions->start($id);
        $this->signedIn = $id;
        $this->named = ['sign_in', ['via' => 'company']];

        return self::to(rtrim((string) $this->install->get('url'), '/').self::local($asked['to'] ?? null));
    }

    private static function isMicrosoft(array $provider): bool
    {
        return strtolower((string) parse_url($provider['issuer'], PHP_URL_HOST)) === self::MICROSOFT;
    }

    /** @return array<string,mixed> what the provider says about who came back, after every check */
    private function claims(array $provider, string $code, array $asked): array
    {
        $no = fn (string $why) => new Fail(401, 'failed', $why);
        $secret = Seal::open($this->first(), 'company sign-in', $provider['client_secret']) ?? throw $no('The client secret was saved by another installation. Enter it again.');
        $form = ['grant_type' => 'authorization_code', 'code' => $code, 'redirect_uri' => $this->callback(), 'code_verifier' => $asked['verifier']];
        $headers = ['content-type' => 'application/x-www-form-urlencoded'];
        $provider['auth'] === 'post'
            ? $form += ['client_id' => $provider['client_id'], 'client_secret' => $secret]
            : $headers['authorization'] = 'Basic '.base64_encode(rawurlencode($provider['client_id']).':'.rawurlencode($secret));
        $answer = Outside::json('POST', $provider['token'], $headers, http_build_query($form)) ?? throw $no('The provider did not accept the code');
        $token = $answer['id_token'] ?? null;
        $claims = is_string($token) ? Oidc::verify($token, $this->keys($provider['jwks'])) : null;
        if ($claims === null) {
            throw $no('The token of the provider did not check out');
        }
        $for = $claims['aud'] ?? null;
        $mine = $provider['client_id'];
        if (($claims['iss'] ?? null) !== $provider['issuer'] || ! (is_array($for) ? in_array($mine, $for, true) : $for === $mine) || (is_array($for) && count($for) > 1 && ($claims['azp'] ?? null) !== $mine)) {
            throw $no('The token of the provider is for somebody else');
        }
        if (! is_string($claims['nonce'] ?? null) || ! hash_equals($asked['nonce'], $claims['nonce']) || (isset($claims['iat']) && (! is_numeric($claims['iat']) || $claims['iat'] > time() + 60)) || ! is_string($claims['sub'] ?? null) || $claims['sub'] === '') {
            throw $no('The token of the provider is not from this sign-in');
        }
        if (! isset($claims['email'], $claims['email_verified']) && ! self::isMicrosoft($provider) && isset($provider['userinfo']) && is_string($answer['access_token'] ?? null)) {
            // Some providers keep the token short and tell the address here
            $more = Outside::json('GET', $provider['userinfo'], ['authorization' => "Bearer {$answer['access_token']}"]) ?? [];
            if (($more['sub'] ?? null) === $claims['sub']) {
                // Both of one source, so that nothing vouches for an address that stands elsewhere
                $claims = (isset($more['email']) ? ['email' => $more['email'], 'email_verified' => $more['email_verified'] ?? null] : []) + $claims;
            }
        }

        return $claims;
    }

    /** @return array{0:string,1:int,2:array{0:string,1:string}} the address, the role that a rule gives it, and the names */
    private function whoIs(array $claims, array $provider): array
    {
        $no = fn (string $why) => new Fail(403, 'not_allowed', $why);
        $email = is_string($claims['email'] ?? null) ? strtolower(trim($claims['email'])) : '';
        if (filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            throw $no('The provider sent no mail address');
        }
        $yes = fn (mixed $value) => $value === true || $value === 'true';
        // Microsoft doesn't say whether it checked an address, only whether its domain belongs to the company
        $checked = self::isMicrosoft($provider) ? $claims['xms_edov'] ?? null : $claims['email_verified'] ?? null;
        if (! $yes($checked) && ! ($checked === 1 || $checked === '1')) {
            throw $no('The provider does not say that it checked this mail address');
        }
        $domain = substr($email, strrpos($email, '@') + 1);
        $rule = array_values(array_filter($this->kept()['rules'] ?? [], fn ($rule) => $rule['domain'] === $domain))[0] ?? throw $no("No rule lets in addresses of {$domain}");
        if (isset($provider['org_claim'])) {
            $org = $claims[$provider['org_claim']] ?? null;
            if (! is_string($org) || ! isset($rule['org']) || strcasecmp($org, $rule['org']) !== 0) {
                throw $no('This account does not belong to the organization that the rule names');
            }
        }
        $name = fn (string $claim) => is_string($claims[$claim] ?? null) ? mb_substr(trim($claims[$claim]), 0, 100) : '';

        return [$email, self::ROLES[$rule['role']], [$name('given_name'), $name('family_name')]];
    }

    /**
     * Finds the login of this account, or makes one that has no password. A rule never changes the role of somebody who is here.
     *
     * The account decides, not its address: whoever gets a new address keeps the login, and whoever gets an old address
     * does not get the login that somebody else had under it.
     */
    private function join(string $email, int $role, array $names, string $issuer, string $sub): string
    {
        $no = fn (string $why, string $kind = 'not_allowed') => new Fail(403, $kind, $why);
        $id = $refused = null;
        $this->install->change(function (array $config) use (&$id, &$refused, $email, $role, $names, $issuer, $sub, $no) {
            $login = $config['login'];
            if (strcasecmp($login['email'] ?? '', $email) === 0 || strcasecmp($login['username'], $email) === 0) {
                throw $no('This address belongs to the login of the server, which signs in with its password');
            }
            $gone = $config['company']['gone'][self::mark($issuer, $sub)] ?? null;
            $there = self::holder($config, $issuer, $sub) ?? array_key_first(array_filter($config['users'] ?? [], fn ($person) => strcasecmp($person['email'] ?? '', $email) === 0));
            if ($there !== null) {
                $id = (string) $there;
                $person = $config['users'][$id];
                if (! self::opens($person['role'], $config['company'] ?? [])) {
                    throw $no('This is the login of an owner or administrator, which company sign-in may not open', 'owner');
                }
                if (($person['totp'] ?? null) !== null) {
                    throw $no('This person has a second step, which only a sign-in with the password asks for', 'two_step');
                }
                $known = $person['company'][$issuer] ?? null;
                if ($known !== $sub && ($known !== null || ($gone !== null && $gone !== $email))) {
                    // Kept for the owner, who sees it on the page and decides
                    $config['company']['waiting'][$id] = ['issuer' => $issuer, 'sub' => $sub, 'email' => $person['email'], 'name' => trim(implode(' ', $names)), 'at' => gmdate('c')];
                    $refused = $no('Another account at the provider has the address of this login now. An owner can let it in on the Company sign-in page.', 'other_account');

                    return $config;
                }
                $config['users'][$id] = ['company' => [$issuer => $sub] + ($person['company'] ?? []), 'last_sign_in_at' => gmdate('c')] + $person;
                unset($config['company']['gone'][self::mark($issuer, $sub)]);

                return $config;
            }
            $invited = array_filter($config['invitations'] ?? [], fn ($one) => strcasecmp($one['email'], $email) === 0 && strtotime($one['expires_at']) > time());
            if ($invited !== []) {
                // Somebody chose this role for this very address, and the provider says whose it is
                $role = reset($invited)['role'];
                if (! self::opens($role, $config['company'] ?? [])) {
                    throw $no('This person was invited as an owner or administrator, and has to choose a password with the link of the invitation', 'owner');
                }
                $config['invitations'] = array_diff_key($config['invitations'], $invited);
            } elseif ($gone !== null || in_array($email, $config['company']['removed'] ?? [], true)) {
                throw $no('This person was removed from the team, and comes back with an invitation only');
            }
            if (array_filter($config['users'] ?? [], fn ($person) => strcasecmp($person['username'], $email) === 0) !== []) {
                throw $no('Somebody else has this address as a user name');
            }
            $id = 'u'.bin2hex(random_bytes(8));
            $config['users'][$id] = ['id' => $id, 'username' => $email, 'email' => $email, 'first_name' => $names[0], 'last_name' => $names[1], 'role' => $role, 'password' => null, 'totp' => null, 'codes' => [], 'created_at' => gmdate('c'), 'last_sign_in_at' => gmdate('c'), 'company' => [$issuer => $sub]];
            unset($config['company']['gone'][self::mark($issuer, $sub)]);

            return self::welcome($config, $email);
        });
        if ($refused !== null) {
            throw $refused;
        }

        return $id;
    }

    /** Somebody was removed: no rule brings them back, whatever address they have next. @param array<string,mixed> $config @param array<string,mixed> $person */
    public static function block(array $config, array $person): array
    {
        $email = strtolower((string) ($person['email'] ?? ''));
        if ($email !== '') {
            $config['company']['removed'] = array_values(array_unique([...$config['company']['removed'] ?? [], $email]));
        }
        foreach ($person['company'] ?? [] as $issuer => $sub) {
            $config['company']['gone'][self::mark((string) $issuer, $sub)] = $email;
        }
        if (isset($person['id'])) {
            unset($config['company']['waiting'][$person['id']]);
        }

        return $config;
    }

    /** Somebody was invited and came. @param array<string,mixed> $config */
    public static function welcome(array $config, string $email): array
    {
        if (isset($config['company']['removed'])) {
            $config['company']['removed'] = array_values(array_diff($config['company']['removed'], [strtolower($email)]));
        }

        return $config;
    }
}
