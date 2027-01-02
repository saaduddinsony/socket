<?php

namespace Socket\Core\Auth;

use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** The people who can sign in, their identities, and how the API shows them. */
final class Users
{
    private Own $own;

    /** From where somebody asks, for the hooks */
    public string $ip = '';

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
    }

    public static function email(mixed $value): string
    {
        $email = is_string($value) ? mb_strtolower(trim($value)) : '';
        if ($email === '') {
            throw new Fail(400, 'validation_failed', 'An email address is required');
        }
        if (strlen($email) > 255 || ! filter_var($email, FILTER_VALIDATE_EMAIL, FILTER_FLAG_EMAIL_UNICODE)) {
            throw new Fail(400, 'validation_failed', 'Unable to validate email address: invalid format');
        }

        return $email;
    }

    public static function phone(mixed $value): string
    {
        $phone = ltrim(preg_replace('/[\s()-]/', '', is_scalar($value) ? (string) $value : ''), '+');
        if (! preg_match('/^[1-9]\d{6,14}$/', $phone)) {
            throw new Fail(400, 'validation_failed', 'Invalid phone number format (E.164 required)');
        }

        return $phone;
    }

    public function checkPassword(mixed $password): string
    {
        if (! is_string($password) || $password === '') {
            throw new Fail(422, 'validation_failed', 'Signup requires a valid password');
        }
        $least = max(6, $this->settings->number('PASSWORD_MIN_LENGTH'));
        if (mb_strlen($password) < $least) {
            throw new Fail(422, 'weak_password', "Password should be at least {$least} characters.");
        }
        // bcrypt reads no further than this
        if (strlen($password) > 72) {
            throw new Fail(422, 'validation_failed', 'Password cannot be longer than 72 characters');
        }
        foreach (explode(':', (string) $this->settings->get('PASSWORD_REQUIRED_CHARACTERS')) as $set) {
            if ($set !== '' && strpbrk($password, $set) === false) {
                throw new Fail(422, 'weak_password', 'Password should contain at least one character of each kind: '.str_replace(':', ', ', (string) $this->settings->get('PASSWORD_REQUIRED_CHARACTERS')));
            }
        }
        if ($this->settings->on('PASSWORD_HIBP_ENABLED')) {
            // Only the first five digits of the hash leave this server
            $hash = strtoupper(sha1($password));
            $answer = \Socket\Core\Support\Net::request('GET', 'https://api.pwnedpasswords.com/range/'.substr($hash, 0, 5), ['add-padding' => 'true'], null, 3000);
            if ($answer['status'] === 200 && preg_match('/^'.substr($hash, 5).':(?!0\b)/m', $answer['body'])) {
                throw new Fail(422, 'weak_password', 'Password is known to be weak and easy to guess, please choose a different one.');
            }
        }

        return $password;
    }

    public static function hash(string $password): string
    {
        return password_hash($password, PASSWORD_BCRYPT, ['cost' => 10]);
    }

    public function find(string $id): ?array
    {
        $id = Uuid::normal($id);

        return $id === null ? null : $this->own->one('auth.users', ['id' => $id]);
    }

    /** Not those who come through their company: they have an account of their own, also when the address is the same */
    public function byEmail(string $email): ?array
    {
        return $this->own->one('auth.users', ['email' => $email, 'is_sso_user' => false]);
    }

    public function byPhone(string $phone): ?array
    {
        return $this->own->one('auth.users', ['phone' => $phone]);
    }

    /**
     * Makes a user, with an identity for each way they sign in.
     *
     * @param  array<string,mixed>  $row
     * @param  list<array{provider:string,id:string,data:array}>  $identities
     * @param  ?callable(array):mixed  $with  what is written along with the user, or not at all
     */
    public function create(array $row, array $identities, ?callable $with = null): array
    {
        $row = self::complete($row, $identities);
        $this->beforeCreated($row);
        $user = $this->save($row, $identities, $with);
        $this->afterCreated($user);

        return $user;
    }

    /**
     * Does everything that a new account takes for an address that has one, and takes it back. So the time of an
     * answer doesn't tell either who is here. What triggers of the app's own do is taken back with it.
     *
     * @param  callable(string):array{0:array<string,mixed>,1:list<array>}  $build  the user and the identities of an address
     * @param  callable(array):mixed  $with  as in create()
     * @param  callable():mixed  $instead  what is written in place of it
     * @param  bool  $counts  whether a refusal by the app's hook or a trigger counts, as it does for somebody new
     */
    public function rehearse(string $to, callable $build, callable $with, callable $instead, bool $counts): void
    {
        if ($counts) {
            [$row, $identities] = $build($to);
            $this->beforeCreated(self::complete($row, $identities));
        }
        // The address itself is taken. Its domain stays, because triggers go by it.
        [$row, $identities] = $build(str_contains($to, '@') ? bin2hex(random_bytes(10)).strrchr($to, '@') : '999'.random_int(100_000_000_000, 999_999_999_999));
        $row = self::complete($row, $identities);
        $back = new \RuntimeException('Taken back');
        $this->project->db->transaction(function () use ($row, $identities, $with, $instead, $counts, $back) {
            try {
                $this->project->db->transaction(function () use ($row, $identities, $with, $counts, $back) {
                    $this->save($row, $identities, $with, $counts);
                    throw $back;
                });
            } catch (\RuntimeException $error) {
                if ($error !== $back && $counts) {
                    throw $error;
                }
            }
            $instead();
        });
    }

    private static function complete(array $row, array $identities): array
    {
        $now = Time::now();
        $providers = array_column($identities, 'provider');
        $row += [
            'id' => Uuid::v4(), 'instance_id' => Uuid::NIL, 'aud' => 'authenticated', 'role' => 'authenticated', 'email' => null, 'phone' => null,
            'raw_app_meta_data' => [], 'raw_user_meta_data' => new \stdClass, 'is_anonymous' => false, 'created_at' => $now, 'updated_at' => $now,
        ];
        $app = self::plain($row['raw_app_meta_data']);
        if ($providers !== []) {
            $app += ['provider' => $providers[0], 'providers' => $providers];
        }
        $row['raw_app_meta_data'] = Json::encode((object) $app);
        $row['raw_user_meta_data'] = is_string($row['raw_user_meta_data']) ? $row['raw_user_meta_data'] : Json::encode((object) self::plain($row['raw_user_meta_data']));

        return $row;
    }

    private function save(array $row, array $identities, ?callable $with, bool $log = true): array
    {
        try {
            return $this->project->db->transaction(function () use ($row, $identities, $with) {
                $this->own->insert('auth.users', $row);
                foreach ($identities as $identity) {
                    $this->addIdentity($row['id'], $identity);
                }
                $user = $this->find($row['id']);
                $with === null || $with($user);

                return $user;
            });
        } catch (DbError $error) {
            if ($error->sqlstate === '23505' && $this->isTaken($row)) {
                $mail = $row['email'] !== null && $this->byEmail($row['email']) !== null;
                throw new Fail(422, $mail ? 'email_exists' : 'phone_exists', 'A user with this '.($mail ? 'email address' : 'phone number').' has already been registered');
            }
            // A trigger of the app's own made this fail. The owner has to see why.
            $log && $this->project->host?->log('auth', 'error', 'Database error saving new user: '.$error->getMessage(), ['code' => $error->sqlstate]);
            throw new Fail(500, 'unexpected_failure', 'Database error saving new user');
        } catch (\Socket\Core\Sql\SqlError $error) {
            $log && $this->project->host?->log('auth', 'error', 'Database error saving new user: '.$error->getMessage(), ['code' => $error->sqlstate]);
            throw new Fail(500, 'unexpected_failure', 'Database error saving new user');
        }
    }

    private function isTaken(array $row): bool
    {
        return ($row['email'] !== null && $this->byEmail($row['email']) !== null) || ($row['phone'] !== null && $this->byPhone($row['phone']) !== null) || $this->find($row['id']) !== null;
    }

    private function beforeCreated(array $row): void
    {
        if (! $this->settings->on('HOOK_BEFORE_USER_CREATED_ENABLED')) {
            return;
        }
        (new Hook($this->project, $this->settings))->ask('BEFORE_USER_CREATED', ['metadata' => Hook::metadata('before-user-created', $this->ip), 'user' => $this->show($row, [], [])]);
    }

    /** The app's own function hears of a new user once the answer is out, and cannot undo it any more */
    private function afterCreated(array $user): void
    {
        if (! $this->settings->on('HOOK_AFTER_USER_CREATED_ENABLED')) {
            return;
        }
        $event = ['metadata' => Hook::metadata('after-user-created', $this->ip), 'user' => $this->show($user)];
        (new Links($this->project, $this->settings))->later(fn () => (new Hook($this->project, $this->settings))->ask('AFTER_USER_CREATED', $event, true));
    }

    /** @param array{provider:string,id:string,data:array} $identity */
    public function addIdentity(string $userId, array $identity): void
    {
        $this->own->insert('auth.identities', [
            'id' => Uuid::v4(), 'provider_id' => $identity['id'], 'user_id' => $userId, 'provider' => $identity['provider'],
            'identity_data' => Json::encode((object) $identity['data']), 'email' => isset($identity['data']['email']) ? mb_strtolower((string) $identity['data']['email']) : null,
            'last_sign_in_at' => Time::now(),
        ]);
    }

    public static function emailIdentity(string $userId, string $email, bool $verified = false): array
    {
        return ['provider' => 'email', 'id' => $userId, 'data' => ['sub' => $userId, 'email' => $email, 'email_verified' => $verified, 'phone_verified' => false]];
    }

    public static function phoneIdentity(string $userId, string $phone, bool $verified = false): array
    {
        return ['provider' => 'phone', 'id' => $userId, 'data' => ['sub' => $userId, 'phone' => $phone, 'email_verified' => false, 'phone_verified' => $verified]];
    }

    /** Writes down that somebody signs in with this address or number now */
    public function keepIdentity(string $userId, array $identity): void
    {
        $email = isset($identity['data']['email']) ? mb_strtolower((string) $identity['data']['email']) : null;
        if ($this->own->update('auth.identities', ['user_id' => $userId, 'provider' => $identity['provider']], ['email' => $email, 'identity_data' => Json::encode((object) $identity['data']), 'updated_at' => Time::now()]) === 0) {
            $this->addIdentity($userId, $identity);
        }
    }

    public function update(string $id, array $set): array
    {
        $this->own->update('auth.users', ['id' => $id], $set + ['updated_at' => Time::now()]);

        return $this->find($id) ?? throw new Fail(404, 'user_not_found', 'User not found');
    }

    /** Metadata: what is given is put over what is there, and null takes a name away */
    public static function merge(?string $there, mixed $given): string
    {
        // A long number in what stays keeps its digits
        $now = self::plain(Json::decodeExact($there ?? '{}'));
        foreach (self::plain($given) as $name => $value) {
            if ($value === null) {
                unset($now[$name]);
            } else {
                $now[$name] = $value;
            }
        }

        return Json::exact(Json::encode((object) $now));
    }

    /** The names and values of an object, whichever way it was decoded */
    public static function plain(mixed $value): array
    {
        return match (true) {
            $value instanceof \Socket\Core\Support\JsonObject => $value->fields,
            $value instanceof \stdClass => get_object_vars($value),
            is_array($value) => $value,
            default => [],
        };
    }

    public function delete(string $id): void
    {
        if ($this->own->delete('auth.users', ['id' => $id]) === 0) {
            throw new Fail(404, 'user_not_found', 'User not found');
        }
    }

    public function identities(string $userId): array
    {
        return $this->own->all('auth.identities', ['user_id' => $userId], 'created_at');
    }

    public function factors(string $userId): array
    {
        return $this->own->all('auth.mfa_factors', ['user_id' => $userId], 'created_at');
    }

    public static function isBanned(array $user): bool
    {
        return $user['banned_until'] !== null && Time::unix($user['banned_until']) > time();
    }

    /** A user as the API gives it */
    public function show(array $user, ?array $identities = null, ?array $factors = null): array
    {
        $time = fn (string $name) => Time::zulu($user[$name] ?? null);
        $identities ??= $this->identities($user['id']);
        $factors ??= $this->factors($user['id']);
        $shown = [
            'id' => $user['id'], 'aud' => $user['aud'], 'role' => $user['role'], 'email' => $user['email'] ?? '',
            'email_confirmed_at' => $time('email_confirmed_at'), 'invited_at' => $time('invited_at'), 'phone' => $user['phone'] ?? '',
            'phone_confirmed_at' => $time('phone_confirmed_at'), 'confirmation_sent_at' => $time('confirmation_sent_at'),
            'confirmed_at' => $time('email_confirmed_at') ?? $time('phone_confirmed_at'), 'recovery_sent_at' => $time('recovery_sent_at'),
            'new_email' => ($user['new_email'] ?? '') ?: null, 'email_change_sent_at' => $time('email_change_sent_at'),
            'new_phone' => ($user['new_phone'] ?? '') ?: null, 'last_sign_in_at' => $time('last_sign_in_at'),
            'app_metadata' => Json::decode($user['raw_app_meta_data']), 'user_metadata' => Json::decode($user['raw_user_meta_data']),
            'factors' => $factors === [] ? null : array_map(Mfa::show(...), $factors),
            'identities' => array_map(self::showIdentity(...), $identities),
            'created_at' => $time('created_at'), 'updated_at' => $time('updated_at'), 'banned_until' => $time('banned_until'), 'deleted_at' => $time('deleted_at'),
        ];

        return array_filter($shown, fn ($value) => $value !== null) + ['is_anonymous' => (bool) ($user['is_anonymous'] ?? false)];
    }

    public static function showIdentity(array $identity): array
    {
        return array_filter([
            'identity_id' => $identity['id'], 'id' => $identity['provider_id'], 'user_id' => $identity['user_id'], 'identity_data' => Json::decode($identity['identity_data']),
            'provider' => $identity['provider'], 'last_sign_in_at' => Time::zulu($identity['last_sign_in_at']), 'created_at' => Time::zulu($identity['created_at']),
            'updated_at' => Time::zulu($identity['updated_at']), 'email' => $identity['email'],
        ], fn ($value) => $value !== null);
    }

    /** Writes down who did what, for the dashboard's list */
    public function audit(string $action, ?array $user, string $ip, array $more = []): void
    {
        $this->own->insert('auth.audit_log_entries', [
            'id' => Uuid::v4(), 'ip_address' => substr($ip, 0, 64), 'created_at' => Time::now(),
            'payload' => Json::encode(['action' => $action, 'actor_id' => $user['id'] ?? Uuid::NIL, 'actor_username' => $user['email'] ?? $user['phone'] ?? '', 'actor_via_sso' => false,
                'log_type' => str_contains($action, 'token') ? 'token' : (str_starts_with($action, 'user_') ? 'user' : 'account'), 'timestamp' => gmdate('Y-m-d\TH:i:s\Z')] + ($more === [] ? [] : ['traits' => $more])),
        ]);
    }
}
