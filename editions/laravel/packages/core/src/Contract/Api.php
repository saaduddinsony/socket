<?php

namespace Socket\Core\Contract;

use Socket\Core\Access;
use Socket\Core\Auth\Admin;
use Socket\Core\Auth\Settings;
use Socket\Core\Auth\Users;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** What this install can do, and the admin API: /socket/v1. */
final class Api
{
    public const VERSION = '0.27.0';

    private Request $request;

    public function __construct(private Project $project) {}

    private function failed(string $message, string $code, int $status): Reply
    {
        return Reply::json(['message' => $message, 'error' => ['message' => $message, 'code' => $code]], $status);
    }

    public function handle(Request $request): Reply
    {
        $this->request = $request;
        try {
            return $this->route($request->method, $request->path);
        } catch (Fail $fail) {
            return $this->failed($fail->getMessage(), $fail->errorCode, $fail->status);
        } catch (SqlError|DbError $error) {
            $text = $error->getMessage().($error->details === null ? '' : " {$error->details}");

            return $this->failed($text, $error->sqlstate, 422);
        }
    }

    private function flag(mixed $value): bool
    {
        return in_array($value, [true, 'true', '1', 1], true);
    }

    private function route(string $method, string $path): Reply
    {
        $access = new Access($this->project);
        if ($path === '/capabilities') {
            $access->caller($this->request);

            return Reply::json((new Capabilities($this->project))->document(), 200, ['cache-control' => 'no-store']);
        }
        if ($path === '/stripe/webhook') {
            // Stripe has no key of this project. It signs what it sends.
            return $method === 'POST' ? (new \Socket\Core\Stripe\Stripe($this->project))->receive($this->request) : throw new Fail(405, 'method_not_allowed', 'Stripe sends its messages here with POST');
        }
        $access->service($this->request);
        $body = in_array($method, ['POST', 'PUT', 'DELETE'], true) ? $this->request->fields() : [];
        $param = $this->request->param(...);

        return match ("{$method} {$path}") {
            'GET /admin/settings' => Reply::json($this->settings()),
            'POST /admin/schema/apply' => $this->apply($body),
            'GET /admin/export' => Reply::json((new Bundle($this->project))->export($this->flag($param('seed')), $this->schemas($param('schemas')), $this->authSettings()), 200, ['cache-control' => 'no-store']),
            'POST /admin/import' => $this->import(),
            'GET /admin/rows' => new Reply(200, (new Rows($this->project))->read($param('table'), $param('after'), $param('limit')), ['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'no-store']),
            'POST /admin/rows' => Reply::json($this->writeRows()),
            'GET /admin/users' => new Reply(200, Json::exact(Json::encode($this->readUsers($param('after'), $param('limit')))), ['content-type' => 'application/json; charset=utf-8', 'cache-control' => 'no-store']),
            'POST /admin/users' => Reply::json($this->writeUsers()),
            default => str_starts_with($path, '/admin/functions') ? (new \Socket\Core\Functions\Admin($this->project))->handle($method, substr($path, 16), $body) : throw new Fail(404, 'not_found', 'There is nothing at this address'),
        };
    }

    private function decoded(): array
    {
        $value = Json::decodeExact($this->request->body() === '' ? '{}' : $this->request->body());

        return $value instanceof \Socket\Core\Support\JsonObject ? $value->fields : [];
    }

    public function authSettings(): array
    {
        $settings = new Settings($this->project);

        return ['disable_signup' => $settings->on('DISABLE_SIGNUP'), 'mailer_autoconfirm' => $settings->on('MAILER_AUTOCONFIRM'),
            'external' => ['email' => $settings->on('EXTERNAL_EMAIL_ENABLED'), 'anonymous_users' => $settings->on('EXTERNAL_ANONYMOUS_USERS_ENABLED'), 'phone' => $settings->on('EXTERNAL_PHONE_ENABLED')]];
    }

    private function settings(): array
    {
        $db = $this->project->db;

        return [
            'project' => ['ref' => $this->project->ref(), 'name' => $this->project->config['name']],
            'api' => ['url' => $this->project->url(), 'schemas' => $this->project->setting('api.schemas', ['public', 'storage'])],
            'auth' => $this->authSettings(),
            'database' => ['engine' => Bundle::database($db), 'version' => $db->version, 'extensions' => array_keys($this->project->catalog()->extensions)],
        ];
    }

    private function apply(array $body): Reply
    {
        $sql = $body['sql'] ?? null;
        if (! is_string($sql) || trim($sql) === '') {
            throw new Fail(400, 'bad_input', 'Send the SQL to apply as { "sql": "..." }');
        }
        $dry = $this->flag($body['dry_run'] ?? $this->request->param('dry_run'));
        $done = $this->project->engine()->script($sql, $dry);

        return Reply::json(['applied' => ! $dry, 'dry_run' => $dry] + ($done['notes'] === [] ? [] : ['notes' => $done['notes']]));
    }

    private function schemas(?string $text): ?array
    {
        if ($text === null || $text === '') {
            return null;
        }
        $names = array_values(array_filter(array_map(trim(...), explode(',', $text))));
        foreach ($names as $name) {
            if (Catalog::isReserved($name)) {
                throw new Fail(400, 'bad_input', "The schema \"{$name}\" belongs to Socket and is not exported");
            }
        }

        return $names;
    }

    private function import(): Reply
    {
        $mode = $this->request->param('mode') ?: 'create';
        if (! in_array($mode, ['create', 'replace'], true)) {
            throw new Fail(400, 'bad_input', 'mode is "create" or "replace"');
        }

        // The key of a project changes what is in the project. Who may sign in there is for the people who run it.
        $token = trim($this->request->header('x-socket-access-token') ?? '');
        $changed = $token === '' ? null : $this->project->host->settingsBy($this->project, $token);

        $bundle = json_decode($this->request->body(), true);
        // A trial that is asked for in the wrong place must not be the real thing
        $dry = $this->flag($this->request->param('dry_run')) || (is_array($bundle) && $this->flag($bundle['dry_run'] ?? null));

        return Reply::json((new Bundle($this->project))->import($bundle, $mode, $dry, $changed));
    }

    private function writeRows(): array
    {
        $body = $this->decoded();
        if (($body['quiet'] ?? null) === true) {
            return (new Rows($this->project))->writeQuietly($body['parts'] ?? [['table' => $body['table'] ?? null, 'rows' => $body['rows'] ?? null]], $body['on_conflict'] ?? null);
        }

        return (new Rows($this->project))->write($body['table'] ?? null, $body['rows'] ?? null, $body['on_conflict'] ?? null);
    }

    // ------------------------------------------------------------------ users

    private const FIELDS = ['id', 'aud', 'role', 'email', 'phone', 'encrypted_password', 'email_confirmed_at', 'phone_confirmed_at', 'raw_app_meta_data', 'raw_user_meta_data', 'created_at', 'updated_at', 'banned_until', 'is_anonymous', 'is_sso_user'];

    private function readUsers(?string $after, ?string $limit): array
    {
        $size = Rows::size($limit, 500, 1000);
        $cursor = '';
        if (($after ?? '') !== '') {
            $cursor = Uuid::normal(json_decode(\Socket\Core\Support\Jwt::unpack($after) ?? '', true)) ?? throw new Fail(400, 'bad_input', '"after" is not a cursor this API gave out');
        }
        $db = $this->project->db;
        $rows = $db->all($this->project->sql('select * from {auth.users}'.($cursor === '' ? '' : ' where id > ?').' order by id limit '.($size + 1)), $cursor === '' ? [] : [$cursor]);
        $more = count($rows) > $size;
        $rows = array_slice($rows, 0, $size);
        $identities = [];
        foreach ($rows === [] ? [] : (new Own($this->project))->all('auth.identities', ['user_id' => array_column($rows, 'id')], 'created_at') as $identity) {
            $identities[$identity['user_id']][] = ['provider' => $identity['provider'], 'provider_id' => $identity['provider_id'], 'identity_data' => Json::decodeExact($identity['identity_data']),
                'last_sign_in_at' => Time::json($identity['last_sign_in_at']), 'created_at' => Time::json($identity['created_at']), 'updated_at' => Time::json($identity['updated_at'])];
        }
        $ids = array_column($rows, 'id');
        $steps = $passkeys = [];
        foreach ($ids === [] ? [] : (new Own($this->project))->all('auth.mfa_factors', ['user_id' => $ids, 'status' => 'verified'], 'created_at') as $factor) {
            $steps[$factor['user_id']][] = $factor['factor_type'];
        }
        foreach ($ids === [] ? [] : (new Own($this->project))->all('auth.webauthn_credentials', ['user_id' => $ids]) as $passkey) {
            $passkeys[$passkey['user_id']] = ($passkeys[$passkey['user_id']] ?? 0) + 1;
        }
        $users = array_map(function (array $row) use ($identities, $steps, $passkeys) {
            $user = array_intersect_key($row, array_flip(self::FIELDS));
            foreach ($user as $name => $value) {
                $user[$name] = match (true) {
                    str_ends_with($name, '_at') || $name === 'banned_until' => Time::json($value),
                    str_starts_with($name, 'raw_') => Json::decodeExact($value),
                    str_starts_with($name, 'is_') => (bool) $value,
                    default => $value,
                };
            }

            // A second step and a passkey are bound to the install they were made on
            $left = array_filter(['second_steps' => $steps[$row['id']] ?? [], 'passkeys' => $passkeys[$row['id']] ?? 0]);

            return $user + ['identities' => $identities[$row['id']] ?? []] + ($left === [] ? [] : ['left_behind' => $left]);
        }, $rows);

        return ['users' => $users, 'next' => $more ? \Socket\Core\Support\Jwt::pack(Json::encode(end($rows)['id'])) : null];
    }

    private function writeUsers(): array
    {
        $body = $this->decoded();
        $users = $body['users'] ?? null;
        $bad = new Fail(400, 'bad_input', 'Send the users as { "users": [ { "id": "...", ... } ] }');
        if (! is_array($users)) {
            throw $bad;
        }
        if (count($users) > 1000) {
            throw new Fail(400, 'bad_input', 'Send at most 1000 users at a time');
        }
        // With "quiet": true no trigger of the project runs, and the whole page goes in or none of it
        $quiet = ($body['quiet'] ?? null) === true;
        $left = ['without_second_step' => [], 'without_passkeys' => []];
        $imported = $quiet
            ? $this->project->engine()->quietly(['auth.users', 'auth.identities'], function (Own $own) use ($users, $bad, &$left) {
                $left = array_map(fn () => [], $left);

                return $this->insertUsers($own, $users, $bad, $left);
            })
            : $this->insertUsers(new Own($this->project), $users, $bad, $left);

        $silenced = fn () => array_merge(...array_map($this->project->catalog()->onInsert(...), ['auth.users', 'auth.identities']));

        return ($quiet ? ['quiet' => true, 'silenced' => $silenced()] : []) + ['imported' => $imported, 'skipped' => count($users) - $imported] + $left;
    }

    /** @param array<string,list<string>> $left who arrived without a second step or a passkey that they had */
    private function insertUsers(Own $own, array $users, Fail $bad, array &$left): int
    {
        $accounts = new Users($this->project, new Settings($this->project));
        $imported = 0;
        foreach ($users as $user) {
            $user = Users::plain($user);
            $id = Uuid::normal($user['id'] ?? null) ?? throw $bad;
            $email = is_string($user['email'] ?? null) && $user['email'] !== '' ? mb_strtolower($user['email']) : null;
            $phone = is_string($user['phone'] ?? null) && $user['phone'] !== '' ? $user['phone'] : null;
            if ($accounts->find($id) !== null || ($email !== null && ($user['is_sso_user'] ?? false) !== true && $accounts->byEmail($email) !== null) || ($phone !== null && $accounts->byPhone($phone) !== null)) {
                continue;
            }
            $time = fn (mixed $value) => is_string($value) ? Time::parse($value) : null;
            $hash = $user['encrypted_password'] ?? null;
            $this->project->db->transaction(function () use ($own, $user, $id, $email, $phone, $time, $hash) {
                $own->insert('auth.users', [
                    'id' => $id, 'instance_id' => Uuid::NIL, 'aud' => is_string($user['aud'] ?? null) ? $user['aud'] : 'authenticated', 'role' => is_string($user['role'] ?? null) && $user['role'] !== '' ? $user['role'] : 'authenticated',
                    'email' => $email, 'phone' => $phone, 'encrypted_password' => is_string($hash) && $hash !== '' ? Admin::knownHash($hash) : null,
                    'email_confirmed_at' => $time($user['email_confirmed_at'] ?? null), 'phone_confirmed_at' => $time($user['phone_confirmed_at'] ?? null),
                    'raw_app_meta_data' => Json::exact(Json::encode((object) Users::plain($user['raw_app_meta_data'] ?? null))), 'raw_user_meta_data' => Json::exact(Json::encode((object) Users::plain($user['raw_user_meta_data'] ?? null))),
                    'created_at' => $time($user['created_at'] ?? null) ?? Time::now(), 'updated_at' => $time($user['updated_at'] ?? null) ?? Time::now(), 'banned_until' => $time($user['banned_until'] ?? null),
                    'is_anonymous' => ($user['is_anonymous'] ?? false) === true, 'is_sso_user' => ($user['is_sso_user'] ?? false) === true,
                ]);
                foreach (is_array($user['identities'] ?? null) ? $user['identities'] : [] as $identity) {
                    $identity = Users::plain($identity);
                    if (! is_string($identity['provider'] ?? null) || ! is_string($identity['provider_id'] ?? null) || $own->one('auth.identities', ['provider' => $identity['provider'], 'provider_id' => $identity['provider_id']]) !== null) {
                        continue;
                    }
                    $data = Users::plain($identity['identity_data'] ?? null);
                    $own->insert('auth.identities', ['id' => Uuid::v4(), 'user_id' => $id, 'provider' => $identity['provider'], 'provider_id' => $identity['provider_id'], 'identity_data' => Json::exact(Json::encode((object) $data)),
                        'email' => is_string($data['email'] ?? null) ? mb_strtolower($data['email']) : null, 'last_sign_in_at' => $time($identity['last_sign_in_at'] ?? null), 'created_at' => $time($identity['created_at'] ?? null) ?? Time::now(), 'updated_at' => $time($identity['updated_at'] ?? null) ?? Time::now()]);
                }
            });
            $imported++;
            $behind = Users::plain($user['left_behind'] ?? null);
            if (is_array($behind['second_steps'] ?? null) && $behind['second_steps'] !== []) {
                $left['without_second_step'][] = $id;
            }
            if (is_int($behind['passkeys'] ?? null) && $behind['passkeys'] > 0) {
                $left['without_passkeys'][] = $id;
            }
        }

        return $imported;
    }
}
