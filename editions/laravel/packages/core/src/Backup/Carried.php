<?php

namespace Socket\Core\Backup;

use Socket\Core\Dashboard\AuthSettings;
use Socket\Core\Fail;
use Socket\Core\Project;

/**
 * The settings that a new project takes from a backup or from the project it is a branch of. A backup can come from
 * anybody, so this is a list of what may come in. Whatever is not on it stays behind, also what a later version adds:
 *
 * - functions in PHP, which versions of them may run, and where Deno is: they reach the whole hosting account
 * - what belongs to this server, and the key of storage links
 * - whom Socket sends mail through or tells about users (SMTP, hooks), captcha and sign-in with other services:
 *   they need secrets that a copy does not have, and would speak in the name of the first project
 */
final class Carried
{
    private const AUTH = '/^(SITE_URL|URI_ALLOW_LIST|DISABLE_SIGNUP|JWT_EXP|EXTERNAL_(EMAIL|ANONYMOUS_USERS)_ENABLED|MAILER_[A-Z_]+|PASSWORD_[A-Z_]+|SMTP_MAX_FREQUENCY'
        .'|SECURITY_(UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION|MANUAL_LINKING_ENABLED|REFRESH_TOKEN_REUSE_INTERVAL)|REFRESH_TOKEN_ROTATION_ENABLED|SESSIONS_[A-Z_]+|MFA_[A-Z_]+|RATE_LIMIT_[A-Z_]+|PASSKEY_ENABLED|WEBAUTHN_[A-Z_]+)$/D';

    /** Schemas of Socket's own, which no setting opens to the API */
    private const CLOSED = ['auth', 'socket', 'realtime', 'cron', 'net', 'vault', 'ai'];

    /** @param mixed $from the settings as they were written down @return array<string,mixed> */
    public static function into(Project $target, mixed $from): array
    {
        $from = is_array($from) ? $from : [];
        $of = fn (string $part, string $name) => is_array($from[$part] ?? null) ? $from[$part][$name] ?? null : null;
        $number = fn (mixed $value, int $least, int $most) => is_int($value) ? min($most, max($least, $value)) : null;
        $switch = fn (mixed $value) => is_bool($value) ? $value : null;
        $schemas = fn (mixed $value) => is_array($value) && $value !== [] && count($value) <= 100
            && array_filter($value, fn ($one) => ! is_string($one) || ! preg_match('/^[A-Za-z_][A-Za-z0-9_$ -]{0,62}$/D', $one) || in_array(strtolower($one), self::CLOSED, true)) === [] ? array_values($value) : null;
        $settings = [
            'api' => ['schemas' => $schemas($of('api', 'schemas')), 'search_path' => $schemas($of('api', 'search_path')), 'max_rows' => $number($of('api', 'max_rows'), 1, 1_000_000)],
            'auth' => self::auth($target, $from['auth'] ?? null),
            'storage' => ['file_size_limit' => $number($of('storage', 'file_size_limit'), 1, PHP_INT_MAX), 's3' => $switch($of('storage', 's3'))],
            'functions' => ['seconds' => $number($of('functions', 'seconds'), 1, 400)],
            'graphql' => ['off' => $switch($of('graphql', 'off')), 'inflect_names' => $switch($of('graphql', 'inflect_names'))],
            'realtime' => ['poll_ms' => $number($of('realtime', 'poll_ms'), 250, 60_000)],
            'backups' => ['daily' => $switch($of('backups', 'daily')), 'keep_days' => $number($of('backups', 'keep_days'), 1, 365)],
        ];

        return array_filter(array_map(fn ($part) => array_filter($part, fn ($value) => $value !== null), $settings));
    }

    /** @return array<string,mixed> what the dashboard would take too */
    private static function auth(Project $target, mixed $from): array
    {
        $wanted = array_filter(is_array($from) ? $from : [], fn ($value, $name) => is_scalar($value) && is_string($name) && preg_match(self::AUTH, $name), ARRAY_FILTER_USE_BOTH);
        $check = new AuthSettings($target);
        try {
            return $check->check($wanted);
        } catch (Fail) {
            $good = [];
            foreach ($wanted as $name => $value) {
                try {
                    $good += $check->check([$name => $value]);
                } catch (Fail) {
                    // Not a value that this setting has. It keeps the usual one.
                }
            }

            return $good;
        }
    }
}
