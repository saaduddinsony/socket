<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Auth\Settings;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Outside;

/** The sign-in settings as the dashboard's forms read and write them. */
final class AuthSettings
{
    /** What can be set in the other edition, and does nothing here yet. It cannot be switched on, so that nobody relies on it. */
    private const NOT_YET = '/^(EXTERNAL_PHONE|EXTERNAL_WEB3_.+|SAML|OAUTH_SERVER|MFA_PHONE_.+|HOOK_(MFA_VERIFICATION_ATTEMPT|PASSWORD_VERIFICATION_ATTEMPT|SEND_SMS|SEND_EMAIL|AFTER_USER_CREATED)|MAILER_NOTIFICATIONS_.+)_ENABLED$/';

    public function __construct(private Project $project) {}

    /** @return array<string,array{type:string,default:mixed,min?:int,max?:int,oneOf?:list<string>}> */
    private static function fields(): array
    {
        static $fields;

        return $fields ??= json_decode(\Socket\Core\Support\Resource::text('auth-fields.json'), true);
    }

    public function all(): array
    {
        $settings = new Settings($this->project);
        $all = [];
        foreach (self::fields() as $name => $field) {
            $value = $settings->get($name) ?? $field['default'];
            // A secret is shown as set, never as what it is
            $all[$name] = Settings::isSecret($name) && $value !== '' && $value !== null ? '' : match ($field['type']) {
                'boolean' => filter_var($value, FILTER_VALIDATE_BOOL), 'integer', 'seconds' => (int) $value, 'hours' => (float) $value, default => (string) $value
            };
        }
        $all['SITE_URL'] = $all['SITE_URL'] ?: $this->project->url();

        return $all + ['MFA_ALLOW_LOW_AAL' => true, 'PASSWORD_REQUIRE_CURRENT_PASSWORD' => false, 'SECURITY_SB_FORWARDED_FOR_ENABLED' => false];
    }

    /** @return array<string,mixed> what is to be saved */
    public function check(array $wanted): array
    {
        $fields = self::fields();
        $now = $this->all();
        $save = [];
        $unknown = [];
        foreach ($wanted as $name => $value) {
            $field = $fields[$name] ?? null;
            if ($field === null) {
                if (! in_array($value, [null, '', false, $now[$name] ?? null], true)) {
                    $unknown[] = $name;
                }

                continue;
            }
            if (Settings::isSecret($name) && ($value === null || $value === '')) {
                // The form sends every field, and a secret comes back empty when nobody touched it
                continue;
            }
            $save[$name] = $this->value($name, $field, $value);
            if ($save[$name] === true && preg_match(self::NOT_YET, $name)) {
                $unknown[] = $name;
            }
        }
        if ($unknown !== []) {
            throw new Fail(400, 'invalid_setting', 'Not in this edition yet: '.implode(', ', $unknown).'. Nothing was saved.');
        }
        if (($save['SECURITY_CAPTCHA_ENABLED'] ?? false) === true && ($save['SECURITY_CAPTCHA_SECRET'] ?? '') === '' && (string) (new Settings($this->project))->get('SECURITY_CAPTCHA_SECRET') === '') {
            throw new Fail(400, 'invalid_setting', 'Captcha protection needs the secret key of hCaptcha or Turnstile. Nothing was saved.');
        }
        $this->passkeys($save);
        foreach (['CUSTOM_ACCESS_TOKEN', 'BEFORE_USER_CREATED'] as $hook) {
            $uri = $save["HOOK_{$hook}_URI"] ?? '';
            if ($uri !== '' && ! preg_match('#^(https?|pg-functions)://#', $uri)) {
                throw new Fail(400, 'invalid_setting', 'A hook is an address that starts with https:// or pg-functions://');
            }
        }

        foreach ($save as $name => $value) {
            // What was there before stays as it is, and is asked about when it is called
            if (is_string($value) && preg_match('#^HOOK_.+_URI$|^EXTERNAL_.+_URL$#', $name) && preg_match('#^https?:#i', $value) && $value !== ($now[$name] ?? null) && ($why = Outside::wrong($value, $this->project->url())) !== null) {
                throw new Fail(400, 'invalid_setting', "{$name}: {$why}");
            }
        }

        return $save;
    }

    /** A wrong name or origin would only show once somebody cannot sign in */
    private function passkeys(array $save): void
    {
        $settings = new Settings($this->project);
        $now = fn (string $name) => trim((string) ($save[$name] ?? $settings->get($name)));
        if (! filter_var($save['PASSKEY_ENABLED'] ?? $settings->get('PASSKEY_ENABLED'), FILTER_VALIDATE_BOOL) || array_intersect_key($save, ['PASSKEY_ENABLED' => 1, 'WEBAUTHN_RP_ID' => 1, 'WEBAUTHN_RP_ORIGINS' => 1]) === []) {
            return;
        }
        $wrong = fn (string $why) => new Fail(400, 'invalid_setting', "{$why}. Nothing was saved.");
        $site = strtolower($now('WEBAUTHN_RP_ID'));
        if (! preg_match('/^[a-z0-9-]+(\.[a-z0-9-]+)*$/D', $site)) {
            throw $wrong('Passkeys need the domain of your app as Relying Party ID, such as example.com');
        }
        $origins = preg_split('/[\s,]+/', $now('WEBAUTHN_RP_ORIGINS'), -1, PREG_SPLIT_NO_EMPTY);
        if ($origins === []) {
            throw $wrong('Passkeys need the address of your app among the origins, such as https://example.com');
        }
        foreach ($origins as $origin) {
            $at = parse_url($origin);
            $host = strtolower($at['host'] ?? '');
            $local = $host === 'localhost' || str_ends_with($host, '.localhost');
            if (array_diff(array_keys($at ?: ['?' => 1]), ['scheme', 'host', 'port']) !== [] || ! (($at['scheme'] ?? '') === 'https' || (($at['scheme'] ?? '') === 'http' && $local)) || ($host !== $site && ! str_ends_with($host, ".{$site}"))) {
                throw $wrong("\"{$origin}\" is not an https address of {$site}");
            }
        }
    }

    private function value(string $name, array $field, mixed $value): mixed
    {
        $wrong = fn (string $why) => new Fail(400, 'invalid_setting', "{$name} {$why}");
        switch ($field['type']) {
            case 'boolean':
                return is_bool($value) ? $value : (in_array($value, ['true', 'false'], true) ? $value === 'true' : throw $wrong('is on or off'));
            case 'integer':
            case 'seconds':
                $value = is_string($value) && preg_match('/^\d+$/', $value) ? (int) $value : ($value ?? $field['default']);
                if (! is_int($value) || $value < ($field['min'] ?? 0) || $value > ($field['max'] ?? 2 ** 31 - 1)) {
                    throw $wrong('must be a whole number between '.($field['min'] ?? 0).' and '.($field['max'] ?? 2 ** 31 - 1));
                }

                return $value;
            case 'hours':
                return is_numeric($value) && $value >= 0 ? (float) $value : throw $wrong('must be a number of hours');
            default:
                $value = (string) ($value ?? '');
                if (isset($field['oneOf']) && $value !== '' && ! in_array($value, $field['oneOf'], true)) {
                    throw $wrong('must be one of '.implode(', ', $field['oneOf']));
                }
                if (str_contains($value, "\0") || ($field['type'] !== 'email-template' && preg_match('/[\r\n]/', $value))) {
                    throw $wrong('holds a character that is not allowed');
                }

                return $value;
        }
    }
}
