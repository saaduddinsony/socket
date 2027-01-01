<?php

namespace App\Dashboard;

use App\Socket\Install;
use Socket\Core\Auth\Limits;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Seal;

/** The people who may sign in to the dashboard. They are in the settings file, so that a login works without the database. */
final class Accounts
{
    public const ROLES = [Who::OWNER => ['Owner', 'Everything, including the team and the keys'], Who::ADMINISTRATOR => ['Administrator', 'Everything apart from owners'], Who::DEVELOPER => ['Developer', 'The database, files, functions and users of the apps'], Who::READ_ONLY => ['Read-only', 'Projects and settings, to look at. No SQL, no table rows, no keys or passwords']];

    public function __construct(private Install $install) {}

    /** @return array<string,array> id => person, the server's own login first */
    public function all(): array
    {
        $login = $this->install->get('login');

        return ['owner' => ['id' => 'owner', 'email' => $login['email'] ?? '', 'first_name' => '', 'last_name' => '', 'role' => Who::OWNER, 'created_at' => $this->install->get('installed_at')] + $login] + $this->install->get('users', []);
    }

    public function find(?string $id): ?Who
    {
        $person = $id === null ? null : ($this->all()[$id] ?? null);

        return $person === null ? null : new Who($person['id'], $person['email'] ?? '', $person['username'], $person['role'], $person['id'] === 'owner');
    }

    /** Somebody by user name or email address, with the right password. @return ?array */
    public function check(string $name, string $password): ?array
    {
        $found = null;
        foreach ($this->all() as $person) {
            if (strcasecmp($person['username'], $name) === 0 || (($person['email'] ?? '') !== '' && strcasecmp($person['email'], $name) === 0)) {
                $found = $person;
                break;
            }
        }
        // The same time for a name that exists and one that does not
        $right = password_verify($password, $found['password'] ?? '$2y$12$JsGpXZzkI3YkLk7D2vLzbeLrC5ZkPq8PZxqkRZpcs9oZ5uQmcVwKi');

        // Who signs in with the company has no password, so none is right
        return ($found['password'] ?? null) !== null && $right ? $found : null;
    }

    public function change(string $id, array $set): void
    {
        $this->install->change(function (array $config) use ($id, $set) {
            if ($id === 'owner') {
                $config['login'] = $set + $config['login'];
            } elseif (isset($config['users'][$id])) {
                $config['users'][$id] = $set + $config['users'][$id];
            }

            return $config;
        });
    }

    public function setPassword(string $id, mixed $now, mixed $new): void
    {
        $kept = $this->all()[$id]['password'];
        if ($kept === null) {
            throw new Fail(400, 'no_password', 'You sign in with your company, so there is no password to change here');
        }
        if (! is_string($now) || ! password_verify($now, $kept)) {
            throw new Fail(403, 'wrong_password', 'The current password is not right');
        }
        self::checkPassword($new);
        $this->change($id, ['password' => password_hash($new, PASSWORD_BCRYPT, ['cost' => 12])]);
    }

    public static function checkPassword(mixed $password): void
    {
        if (! is_string($password) || mb_strlen($password) < 10 || strlen($password) > 72) {
            throw new Fail(400, 'weak_password', 'A password has at least 10 characters, and at most 72');
        }
    }

    // ------------------------------------------------------------------ the second step

    public function totp(array $person, Project $project): ?string
    {
        return ($person['totp'] ?? null) === null ? null : Seal::open($project, "totp:{$person['id']}", $person['totp']);
    }

    public static function code(string $secret, int $step): string
    {
        $hash = hash_hmac('sha1', pack('J', $step), $secret, true);
        $at = ord($hash[19]) & 15;

        return str_pad((string) ((unpack('N', $hash, $at)[1] & 0x7FFFFFFF) % 1_000_000), 6, '0', STR_PAD_LEFT);
    }

    /** @return ?string what was used: "app" or "recovery" */
    public function secondStep(array $person, Project $project, string $code): ?string
    {
        $code = preg_replace('/[\s-]/', '', $code);
        $secret = $this->totp($person, $project);
        if ($secret !== null && preg_match('/^\d{6}$/', $code)) {
            foreach ([0, -1, 1] as $drift) {
                $step = intdiv(time(), 30) + $drift;
                // Each code counts once
                if ($step > ($person['totp_last'] ?? 0) && hash_equals(self::code($secret, $step), $code)) {
                    $this->change($person['id'], ['totp_last' => $step]);

                    return 'app';
                }
            }
        }
        foreach ($person['codes'] ?? [] as $index => $hash) {
            if (hash_equals($hash, hash('sha256', strtolower($code)))) {
                $left = $person['codes'];
                unset($left[$index]);
                $this->change($person['id'], ['codes' => array_values($left)]);

                return 'recovery';
            }
        }

        return null;
    }

    public function limits(Project $project): Limits
    {
        return new Limits($project);
    }
}
