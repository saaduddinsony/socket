<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Auth\Settings;
use Socket\Core\Auth\Sso;
use Socket\Core\Auth\Texts;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Outside;

/** The sign-in settings as the dashboard's forms read and write them. */
final class AuthSettings
{
    /** What can be set in the other edition, and does nothing here yet. It cannot be switched on, so that nobody relies on it. */
    private const NOT_YET = '/^(EXTERNAL_WEB3_.+|OAUTH_SERVER)_ENABLED$/';

    public function __construct(private Project $project) {}

    public function all(): array
    {
        $settings = new Settings($this->project);
        $all = [];
        foreach (Settings::fields() as $name => $field) {
            $value = $settings->get($name);
            // A secret is shown as set, never as what it is
            $all[$name] = Settings::isSecret($name) && $value !== '' && $value !== null ? '' : match ($field['type']) {
                'boolean' => filter_var($value, FILTER_VALIDATE_BOOL), 'integer', 'seconds' => (int) $value, 'hours' => (float) $value, default => (string) $value
            };
        }
        unset($all['SAML_PRIVATE_KEY']);
        $all['SITE_URL'] = $all['SITE_URL'] ?: $this->project->url();

        return $all + ['MFA_ALLOW_LOW_AAL' => true, 'PASSWORD_REQUIRE_CURRENT_PASSWORD' => false, 'SECURITY_SB_FORWARDED_FOR_ENABLED' => false];
    }

    /** @return array<string,mixed> what is to be saved */
    public function check(array $wanted): array
    {
        $fields = Settings::fields();
        $now = $this->all();
        $save = [];
        $unknown = [];
        foreach ($wanted as $name => $value) {
            $field = $fields[$name] ?? null;
            if ($name === 'SAML_PRIVATE_KEY') {
                // Socket makes it, and nobody is shown it
                continue;
            }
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
        $this->hooks($save);
        $this->texts($save);
        $save += $this->companies($save);

        foreach ($save as $name => $value) {
            // What was there before stays as it is, and is asked about when it is called
            if (is_string($value) && preg_match('#^HOOK_.+_URI$|^EXTERNAL_.+_URL$#', $name) && preg_match('#^https?:#i', $value) && $value !== ($now[$name] ?? null) && ($why = Outside::wrong($value, $this->project->url())) !== null) {
                throw new Fail(400, 'invalid_setting', "{$name}: {$why}");
            }
        }

        return $save;
    }

    /** What a setting will be once these are saved. An empty secret means the one that is there. */
    private function after(array $save): \Closure
    {
        $settings = new Settings($this->project);

        return fn (string $name) => $save[$name] ?? $settings->get($name);
    }

    /** @return array<string,string> the key that company sign-in needs, the first time it is switched on */
    private function companies(array $save): array
    {
        $at = (string) ($save['SAML_EXTERNAL_URL'] ?? '');
        if ($at !== '' && ! preg_match('#^https?://[^\s?\#]+$#Di', $at)) {
            throw new Fail(400, 'invalid_setting', 'The address of company sign-in must be a full one, such as https://example.com/auth/v1. Nothing was saved.');
        }
        if (($save['SAML_ENABLED'] ?? false) !== true || (string) (new Settings($this->project))->get('SAML_PRIVATE_KEY') !== '') {
            return [];
        }
        if (! class_exists(\DOMDocument::class)) {
            throw new Fail(400, 'invalid_setting', 'Company sign-in needs the PHP extension dom (php-xml). Your host can switch it on. Nothing was saved.');
        }

        return Sso::keys();
    }

    private function hooks(array $save): void
    {
        $get = $this->after($save);
        foreach (['CUSTOM_ACCESS_TOKEN', 'BEFORE_USER_CREATED', 'AFTER_USER_CREATED', 'MFA_VERIFICATION_ATTEMPT', 'PASSWORD_VERIFICATION_ATTEMPT', 'SEND_SMS', 'SEND_EMAIL'] as $hook) {
            $wrong = fn (string $why) => new Fail(400, 'invalid_setting', 'The hook "'.strtolower(str_replace('_', ' ', $hook))."\" {$why}. Nothing was saved.");
            $uri = (string) ($save["HOOK_{$hook}_URI"] ?? '');
            if ($uri !== '' && ! preg_match('#^(https?://|pg-functions://[^/]*/[^/?]+/[^/?]+$)#', $uri)) {
                throw $wrong('needs an address that starts with https://, or a function of the database as pg-functions://postgres/schema/function');
            }
            foreach (explode('|', (string) ($save["HOOK_{$hook}_SECRETS"] ?? '')) as $secret) {
                if ($secret !== '' && ! preg_match('#^v1,whsec_[A-Za-z0-9+/=]{32,88}$#D', $secret)) {
                    throw $wrong('has a secret in the wrong format. It starts with v1,whsec_');
                }
            }
            if (($save["HOOK_{$hook}_ENABLED"] ?? false) === true) {
                $uri = (string) $get("HOOK_{$hook}_URI");
                if ($uri === '') {
                    throw $wrong('needs a function to call');
                }
                if (preg_match('#^https?://#', $uri) && (string) $get("HOOK_{$hook}_SECRETS") === '') {
                    throw $wrong('needs a secret, so that whoever is called can check who calls');
                }
            }
        }
    }

    /** Codes by phone need a service that sends them. Without one everybody would wait for a text that never comes. */
    private function texts(array $save): void
    {
        $get = $this->after($save);
        $on = array_filter(['EXTERNAL_PHONE_ENABLED' => 'Sign-in by phone', 'MFA_PHONE_ENROLL_ENABLED' => 'The second step by phone', 'MFA_PHONE_VERIFY_ENABLED' => 'The second step by phone'],
            fn ($name) => filter_var($get($name), FILTER_VALIDATE_BOOL), ARRAY_FILTER_USE_KEY);
        $touched = array_filter($save, fn ($name) => isset($on[$name]) || str_starts_with($name, 'SMS_') || str_starts_with($name, 'HOOK_SEND_SMS_'), ARRAY_FILTER_USE_KEY);
        if ($on !== [] && $touched !== [] && ($why = Texts::missing($get)) !== null) {
            throw new Fail(400, 'invalid_setting', reset($on).' cannot work like this. '.$why.'. Nothing was saved.');
        }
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
            case 'test-otps':
                return is_string($value ??= '') && preg_match('/^(\+?\d+=\d+(,\+?\d+=\d+)*)?$/D', $value) ? $value : throw $wrong('must be a list like 18005550123=789012,18005550124=123456');
            case 'date':
                if ($value === null || $value === '') {
                    return '';
                }

                return is_string($value) && ($time = strtotime($value)) !== false ? gmdate('Y-m-d\TH:i:s\Z', $time) : throw $wrong('must be a date');
            case 'sms-template':
                $value = (string) ($value ?? $field['default']);
                if (str_contains($value, "\0") || preg_match('/\{\{|\}\}/', preg_replace('/\{\{\s*\.Code\s*\}\}/', '', $value)) || ! preg_match('/\{\{\s*\.Code\s*\}\}/', $value)) {
                    throw $wrong('must be a text with {{ .Code }} in it, and no other name in braces');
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
