<?php

namespace App\Dashboard;

use App\Socket\Install;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;

/**
 * Access tokens for the Supabase command line, the management API and AI tools. Only a token's hash
 * is kept, in the settings of the install, where no SQL reaches. A token never does more than
 * whoever made it may do now, and ends with them.
 */
final class Tokens
{
    public const PERMISSIONS = ['projects_read', 'database_read', 'database_write', 'api_keys_read', 'projects_write', 'settings_write', 'api_keys_write'];

    public const LEVELS = [
        'read' => ['projects_read', 'database_read'],
        'write' => ['projects_read', 'database_read', 'database_write'],
        'full' => ['projects_read', 'database_read', 'database_write', 'api_keys_read'],
        'manage' => ['projects_read', 'api_keys_read', 'projects_write', 'settings_write', 'api_keys_write'],
    ];

    private const MOST = 100;

    public function __construct(private Install $install, private Accounts $accounts) {}

    /** What a role may give away at most. @return list<string> */
    private static function most(int $role): array
    {
        return match (true) {
            $role <= Who::ADMINISTRATOR => self::PERMISSIONS,
            $role === Who::DEVELOPER => self::LEVELS['full'],
            default => ['projects_read'],
        };
    }

    private static function level(array $permissions): string
    {
        return match (true) {
            array_intersect(['projects_write', 'settings_write', 'api_keys_write'], $permissions) !== [] => 'manage',
            in_array('api_keys_read', $permissions, true) => 'full',
            in_array('database_write', $permissions, true) => 'write',
            default => 'read',
        };
    }

    private static function show(array $row): array
    {
        return ['id' => $row['id'], 'name' => $row['name'], 'token_alias' => $row['alias'], 'created_at' => $row['created_at'], 'last_used_at' => $row['last_used_at'] ?? null, 'expires_at' => $row['expires_at'], 'scope' => 'limited', 'project_refs' => $row['projects'], 'permissions' => $row['permissions'], 'access' => self::level($row['permissions'])];
    }

    /** @return list<array> */
    public function all(Who $who): array
    {
        return array_map(self::show(...), array_values(array_reverse(array_filter($this->install->get('tokens', []), fn ($row) => $row['by'] === $who->id))));
    }

    public function create(Who $who, array $body): array
    {
        $wrong = fn (string $why) => new Fail(400, 'invalid_token', $why);
        $name = is_string($body['name'] ?? null) ? trim($body['name']) : '';
        if ($name === '' || mb_strlen($name) > 120) {
            throw $wrong($name === '' ? 'Token name is required' : 'Token name is too long');
        }
        if (isset($body['permissions'])) {
            $permissions = is_array($body['permissions']) ? array_values(array_intersect(self::PERMISSIONS, array_filter($body['permissions'], fn ($one) => is_string($one)))) : [];
            if (! is_array($body['permissions']) || count($permissions) !== count(array_unique($body['permissions'], SORT_REGULAR))) {
                throw $wrong('permissions must be a list of: '.implode(', ', self::PERMISSIONS));
            }
        } else {
            $access = $body['access'] ?? 'read';
            $permissions = is_string($access) ? (self::LEVELS[$access] ?? null) : null;
            if ($permissions === null) {
                throw $wrong('access must be one of: read, write, full, manage');
            }
        }
        $permissions = array_values(array_unique(['projects_read', ...$permissions]));
        if (array_diff($permissions, self::most($who->role)) !== []) {
            throw new Fail(403, 'forbidden', 'A token cannot do more than you may do yourself');
        }
        $projects = $body['project_refs'] ?? null;
        if ($projects !== null) {
            if (! is_array($projects) || $projects === [] || array_filter($projects, fn ($ref) => ! is_string($ref) || ! isset($this->install->get('projects')[$ref])) !== []) {
                throw $wrong('project_refs must be a list of project IDs, or left out for every project');
            }
            $projects = array_values(array_unique($projects));
        }
        $until = null;
        if (($body['expires_at'] ?? '') !== '') {
            $until = is_string($body['expires_at']) ? strtotime($body['expires_at']) : false;
            if ($until === false || $until <= time()) {
                throw $wrong($until === false ? 'expires_at is not a date' : 'expires_at is in the past');
            }
        }
        $token = 'sbp_'.bin2hex(random_bytes(20));
        $row = ['name' => $name, 'by' => $who->id, 'alias' => substr($token, 0, 8).'...'.substr($token, -4), 'created_at' => gmdate('Y-m-d\TH:i:s\Z'), 'expires_at' => $until === null ? null : gmdate('Y-m-d\TH:i:s\Z', $until), 'projects' => $projects, 'permissions' => $permissions];
        $this->install->change(function (array $config) use (&$row, $token, $who) {
            if (count(array_filter($config['tokens'] ?? [], fn ($other) => $other['by'] === $who->id)) >= self::MOST) {
                throw new Fail(400, 'too_many_tokens', 'You have '.self::MOST.' tokens. Delete one you no longer use.');
            }
            $config['token_count'] = ($config['token_count'] ?? 0) + 1;
            $row = ['id' => $config['token_count']] + $row;
            $config['tokens'][hash('sha256', $token)] = $row;

            return $config;
        });

        return self::show($row) + ['token' => $token];
    }

    public function delete(Who $who, string $id): bool
    {
        $gone = false;
        $this->install->change(function (array $config) use ($who, $id, &$gone) {
            foreach ($config['tokens'] ?? [] as $hash => $row) {
                if ((string) $row['id'] === $id && $row['by'] === $who->id) {
                    unset($config['tokens'][$hash]);
                    $gone = true;
                }
            }

            return $config;
        });

        return $gone;
    }

    /** What a token allows, or null when it allows nothing */
    public function read(string $token): ?Grant
    {
        if (! preg_match('/^sbp_[a-f0-9]{40}$/D', $token)) {
            return null;
        }
        $hash = hash('sha256', $token);
        $row = $this->install->get('tokens', [])[$hash] ?? null;
        $who = $row === null ? null : $this->accounts->find($row['by']);
        if ($who === null || ($row['expires_at'] !== null && strtotime($row['expires_at']) <= time())) {
            return null;
        }
        if (strtotime($row['last_used_at'] ?? '2000-01-01') < time() - 300) {
            $this->install->change(function (array $config) use ($hash) {
                if (isset($config['tokens'][$hash])) {
                    $config['tokens'][$hash]['last_used_at'] = gmdate('Y-m-d\TH:i:s\Z');
                }

                return $config;
            });
        }

        return new Grant($row['id'], $row['name'], $who, $row['projects'], array_values(array_intersect($row['permissions'], self::most($who->role))));
    }

    /** `Authorization: Bearer <key>`, or a header of the tool's own choosing. @param array<string,string> $headers */
    public static function sent(array $headers): string
    {
        if (preg_match('/^bearer\s+(\S+)\s*$/i', $headers['authorization'] ?? '', $m)) {
            return $m[1];
        }

        return trim($headers['apikey'] ?? '') ?: trim($headers['x-api-key'] ?? '');
    }
}
