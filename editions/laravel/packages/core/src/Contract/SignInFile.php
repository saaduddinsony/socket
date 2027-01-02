<?php

namespace Socket\Core\Contract;

use Socket\Core\Auth\Settings;
use Socket\Core\Dashboard\AuthSettings;
use Socket\Core\Fail;
use Socket\Core\Project;

/**
 * The sign-in settings of a project, as a bundle carries them in auth/config.json: under the names of the
 * management API, and never a secret. A list says what travels, so that whatever a later version adds stays behind.
 *
 * An address, and a service that has its secret here already, stay as they are. Else a folder could have this
 * install send a secret of its own to another place, or its people to another site.
 */
final class SignInFile
{
    private const PLAIN = '/^(DISABLE_SIGNUP|JWT_EXP|EXTERNAL_(EMAIL|ANONYMOUS_USERS|WEB3_ETHEREUM|WEB3_SOLANA)_ENABLED|MAILER_[A-Z_]+|PASSWORD_[A-Z_]+|SMTP_MAX_FREQUENCY'
        .'|SECURITY_(MANUAL_LINKING_ENABLED|REFRESH_TOKEN_REUSE_INTERVAL)|REFRESH_TOKEN_ROTATION_ENABLED|SESSIONS_[A-Z_]+|MFA_(MAX_ENROLLED_FACTORS|TOTP_ENROLL_ENABLED|TOTP_VERIFY_ENABLED)'
        .'|RATE_LIMIT_[A-Z_]+|SMS_(AUTOCONFIRM|MAX_FREQUENCY|OTP_EXP|OTP_LENGTH|TEMPLATE)|MFA_PHONE_(OTP_LENGTH|MAX_FREQUENCY|TEMPLATE))$/D';

    private const ADDRESSES = ['SITE_URL', 'URI_ALLOW_LIST', 'WEBAUTHN_RP_ID', 'WEBAUTHN_RP_DISPLAY_NAME', 'WEBAUTHN_RP_ORIGINS'];

    /** It means the computer that somebody works on, wherever it goes */
    private const LOCAL = '#^(https?://)?(localhost|127\.|\[::1\])#i';

    /** They need something that the install has to have first */
    private const LAST = ['PASSKEY_ENABLED', 'EXTERNAL_PHONE_ENABLED', 'MFA_PHONE_ENROLL_ENABLED', 'MFA_PHONE_VERIFY_ENABLED'];

    /** A text that nobody changed is left out, because each edition has words of its own */
    private const WORDS = '/^(MAILER_(SUBJECTS|TEMPLATES)_|SMS_TEMPLATE$|MFA_PHONE_TEMPLATE$)/';

    private const SERVICE = '/^EXTERNAL_([A-Z0-9_]+)_(ENABLED|CLIENT_ID|URL|EMAIL_OPTIONAL|SKIP_NONCE_CHECK)$/D';

    private const HOOK = '/^HOOK_([A-Z_]+)_(ENABLED|URI)$/D';

    private Settings $settings;

    private AuthSettings $form;

    public function __construct(private Project $project)
    {
        $this->settings = new Settings($project);
        $this->form = new AuthSettings($project);
    }

    private static function isService(string $name): bool
    {
        return preg_match(self::SERVICE, $name, $m) === 1 && isset(Settings::fields()["EXTERNAL_{$m[1]}_SECRET"]);
    }

    private static function service(string $name): string
    {
        preg_match(self::SERVICE, $name, $m);

        return $m[1];
    }

    /** JSON knows no difference between 1 and 1.0 */
    private static function same(mixed $a, mixed $b): bool
    {
        return $a === $b || ((is_int($a) || is_float($a)) && (is_int($b) || is_float($b)) && (float) $a === (float) $b);
    }

    private function isUsual(string $name, mixed $value): bool
    {
        return self::same($value, Settings::DEFAULTS[$name] ?? null) || self::same($value, Settings::fields()[$name]['default'] ?? null);
    }

    /** @return array<string,mixed> */
    public function export(): array
    {
        $all = array_intersect_key($this->form->all(), Settings::fields());
        $all['SITE_URL'] = (string) $this->settings->get('SITE_URL');
        $found = [];
        foreach ($all as $name => $value) {
            $travels = match (true) {
                Settings::isSecret($name) => false,
                in_array($name, self::ADDRESSES, true) => $value !== '',
                in_array($name, self::LAST, true) => true,
                preg_match(self::WORDS, $name) === 1 => ! $this->isUsual($name, $value),
                preg_match(self::PLAIN, $name) === 1 => true,
                self::isService($name) => ($all['EXTERNAL_'.self::service($name).'_CLIENT_ID'] ?? '') !== '' && ! (str_ends_with($name, '_URL') && $value === ''),
                preg_match(self::HOOK, $name, $m) === 1 => str_starts_with((string) $all["HOOK_{$m[1]}_URI"], 'pg-functions://'),
                default => false,
            };
            if ($travels) {
                $found[$name] = $value;
            }
        }
        ksort($found, SORT_STRING);

        return $found;
    }

    /**
     * Looks at the settings of a bundle before anything is written.
     *
     * @param  array<mixed>  $wanted  auth/config.json
     * @param  \Closure(string):bool  $has  whether the project has this function once the bundle is in
     * @return array{write:array<string,mixed>,answer:array{changed:list<string>,kept:list<string>,left_out:list<array{name:string,why:string}>,missing_secrets:list<string>}}
     */
    public function read(array $wanted, string $mode, \Closure $has): array
    {
        $fields = Settings::fields();
        $now = ['SITE_URL' => (string) $this->settings->get('SITE_URL')] + $this->form->all();
        $set = $kept = $out = $missing = $services = [];
        foreach ($wanted as $name => $value) {
            $name = (string) $name;
            $leave = function (string $why) use (&$out, $name) {
                $out[] = ['name' => $name, 'why' => $why];
            };
            if (Settings::isSecret($name) && $value !== '' && $value !== null) {
                throw new Fail(400, 'bad_bundle', "auth/config.json holds {$name}, and a bundle never holds a secret. Enter it in the dashboard.");
            }
            if (! isset($fields[$name]) || Settings::isSecret($name)) {
                $leave('This edition does not have it');
            } elseif (! is_scalar($value)) {
                $leave('Not a value that this setting can have');
            } elseif (self::isService($name)) {
                $services[self::service($name)][$name] = $value;
            } elseif (self::same($value, $now[$name] ?? null)) {
                continue;
            } elseif ($name !== 'URI_ALLOW_LIST' && in_array($name, self::ADDRESSES, true) && preg_match(self::LOCAL, (string) $value)) {
                $leave('It is the address of a computer that somebody works on');
            } elseif (in_array($name, self::ADDRESSES, true)) {
                ($now[$name] ?? '') === '' ? $set[$name] = $value : $kept[] = $name;
            } elseif (preg_match(self::HOOK, $name, $m)) {
                $at = (string) ($wanted["HOOK_{$m[1]}_URI"] ?? '');
                if (! preg_match('#^pg-functions://[^/]*/([^/?]+)/([^/?]+)$#D', $at, $part)) {
                    $leave('Only a hook that calls a function of the database travels');
                } elseif (! $has("{$part[1]}.{$part[2]}")) {
                    $leave("The function {$part[1]}.{$part[2]} is not here");
                } else {
                    ($now["HOOK_{$m[1]}_URI"] ?? '') === '' || $mode === 'replace' ? $set[$name] = $value : $kept[] = $name;
                }
            } elseif (! in_array($name, self::LAST, true) && ! preg_match(self::PLAIN, $name)) {
                $leave('It is set on each install');
            } elseif ($mode !== 'replace' && ! $this->isUsual($name, $now[$name] ?? null)) {
                // Somebody chose it here
                $kept[] = $name;
            } else {
                $set[$name] = $value;
            }
        }
        foreach ($services as $service => $values) {
            $differs = array_filter($values, fn ($value, $name) => ! self::same($value, $now[$name] ?? null), ARRAY_FILTER_USE_BOTH);
            $secret = "EXTERNAL_{$service}_SECRET";
            if ($differs === []) {
                continue;
            }
            if ((string) $this->settings->get($secret) !== '' || (($now["EXTERNAL_{$service}_CLIENT_ID"] ?? '') !== '' && $mode !== 'replace')) {
                array_push($kept, ...array_keys($differs));

                continue;
            }
            // Without its secret nobody could sign in with it, so it waits switched off
            if (($values["EXTERNAL_{$service}_ENABLED"] ?? false) === true) {
                $missing[] = $secret;
            }
            $set += array_diff_key($differs, ["EXTERNAL_{$service}_ENABLED" => 1]);
        }

        $write = $this->fits($set, $out);
        $changed = array_keys(array_filter($write, fn ($value, $name) => ! self::same($value, $now[$name] ?? null), ARRAY_FILTER_USE_BOTH));
        sort($changed, SORT_STRING);
        sort($kept, SORT_STRING);
        sort($missing, SORT_STRING);

        return ['write' => $write, 'answer' => ['changed' => $changed, 'kept' => $kept, 'left_out' => $out, 'missing_secrets' => $missing]];
    }

    /** What the dashboard's own form would take. One that it refuses does not stop the others. */
    private function fits(array $set, array &$out): array
    {
        try {
            return $this->form->check($set);
        } catch (Fail) {
            $good = [];
            uksort($set, fn ($a, $b) => in_array($a, self::LAST, true) <=> in_array($b, self::LAST, true));
            foreach ($set as $name => $value) {
                try {
                    $good += $this->form->check([$name => $value] + $good);
                } catch (Fail $fail) {
                    $out[] = ['name' => $name, 'why' => str_replace(' Nothing was saved.', '', $fail->getMessage())];
                }
            }

            return $good;
        }
    }

    public function save(array $write): void
    {
        if ($write === []) {
            return;
        }
        $settings = $this->project->settings;
        $settings['auth'] = $write + ($settings['auth'] ?? []);
        $this->project->settings = $settings;
        $this->project->host->saveSettings($this->project, $settings);
    }
}
