<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Project;
use Socket\Core\Support\Time;

/** The record of who did what in the dashboard. It is kept with the first project, for the whole install. */
final class Audit
{
    public const DAYS = 365;

    private const ROLES = [Who::OWNER => 'Owner', Who::ADMINISTRATOR => 'Administrator', Who::DEVELOPER => 'Developer', Who::READ_ONLY => 'Read-only'];

    /** Requests that change nothing worth recording */
    private const QUIET = [
        '#^/platform/(telemetry|notifications)(/|$)#',
        '#^/platform/storage/[^/]+/buckets/[^/]+/objects/(list|sign|sign-multi|download|public-url)$#',
        '#^/platform/projects/[^/]+/(api-keys/temporary|analytics/.*)$#',
        '#^/ai/#',
        '#^/platform/project-api/[^/]+/ai/#',
        '#^/self-hosted/gateway-check$#',
    ];

    private const VERBS = ['POST' => 'create', 'PUT' => 'update', 'PATCH' => 'update', 'DELETE' => 'delete'];

    private const THINGS = [
        'access-tokens' => 'an access token', 'auth' => 'the sign-in settings of the project', 'backups' => 'a backup', 'branches' => 'a branch', 'database' => 'the database', 'organization' => 'the organization',
        'pg-meta' => 'the database structure', 'profile' => 'their profile', 'project' => 'the project', 'project-api' => 'the AI service', 'projects' => 'a project', 'storage' => 'storage', 'functions' => 'a function', 'config' => 'the settings of the project', 'content' => 'a saved query', 'webhooks' => 'a webhook',
    ];

    public function __construct(private Project $first) {}

    /** What an answered request is called in the record, or null when it is not worth a line @return ?array{0:string,1:array<string,mixed>} */
    public static function name(string $method, string $path, array $body, int $status, bool $first = true): ?array
    {
        $text = fn (string $key, int $max = 200) => is_scalar($body[$key] ?? null) ? mb_substr((string) $body[$key], 0, $max) : '';
        if ($path === '/self-hosted/sign-in') {
            if ($status < 300 && ! $first) {
                return null; // the password was right, and a code is asked for next
            }

            return $status < 300 ? ['sign_in', []] : ['sign_in.failed', array_filter(['login' => $text('username'), 'step' => $text('ticket') === '' ? '' : 'code'])];
        }
        if (in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)) {
            if (preg_match('#^/platform/database/[^/]+/backups/socket-#', $path)) {
                return ['backups.view', $status < 300 ? [] : ['failed' => true]];
            }

            return $status < 300 && preg_match('#^/(platform/projects/[^/]+/(api-keys|settings)|platform/props/project/[^/]+/api|v1/projects/[^/]+/api-keys)$#', $path) ? ['keys.view', []] : null;
        }
        foreach (self::QUIET as $quiet) {
            if (preg_match($quiet, $path)) {
                return null;
            }
        }
        $refused = $status === 401 || $status === 403 ? ['refused' => 'The role does not allow it'] : ($status >= 400 ? ['failed' => true] : []);
        if (preg_match('#^/platform/pg-meta/[^/]+/query$#', $path)) {
            return self::reads($body['query'] ?? '') ? null : ['sql.run', ['sql' => $text('query', 500)] + $refused];
        }
        $named = match (true) {
            $path === '/self-hosted/sign-out' => ['sign_out', []],
            $path === '/self-hosted/password' => ['password.change', []],
            $path === '/self-hosted/two-step' && $method === 'DELETE' => ['two_step.off', []],
            $path === '/self-hosted/two-step' => $text('action') === 'confirm' ? ['two_step.on', []] : ['', []],
            $path === '/platform/profile' => ['profile.update', []],
            (bool) preg_match('#/members/invitations$#', $path) => ['member.invite', ['member' => $text('email')]],
            (bool) preg_match('#/members/invitations/[0-9a-f]{8}$#', $path) => ['member.invite_revoke', []],
            (bool) preg_match('#/members/invitations/[0-9a-f]{48}$#', $path) => ['member.join', []],
            (bool) preg_match('#/members/([^/]+)$#', $path, $m) && $method === 'DELETE' => ['member.remove', ['id' => $m[1]]],
            (bool) preg_match('#/members/([^/]+)#', $path, $m) => ['member.role', ['id' => $m[1], 'role' => self::ROLES[(int) (basename($path) === $m[1] ? $text('role_id') : basename($path))] ?? '']],
            (bool) preg_match('#^/platform/database/[^/]+/import#', $path) => ['database.import', []],
            (bool) preg_match('#^/platform/database/[^/]+/backups/restore$#', $path) => [['POST' => 'backups.restore', 'PUT' => 'backups.undo', 'DELETE' => 'backups.keep'][$method] ?? '', ['backup' => $text('name')]],
            default => null,
        };
        if ($named !== null) {
            return $named[0] === '' ? null : [$named[0], array_filter($named[1], fn ($value) => $value !== '') + $refused];
        }
        $parts = explode('/', trim($path, '/'));
        $family = match (true) {
            $parts[0] === 'self-hosted' => $parts[1] ?? 'server',
            $parts[0] === 'v1' => $parts[3] ?? $parts[1] ?? 'project',
            ($parts[1] ?? '') === 'organizations' => $parts[3] ?? 'organization',
            ($parts[1] ?? '') === 'projects' => $parts[3] ?? (isset($parts[2]) ? 'project' : 'projects'),
            ($parts[1] ?? '') === 'profile' => $parts[2] ?? 'profile',
            ($parts[1] ?? '') === 'database' => $parts[3] ?? 'database',
            default => $parts[1] ?? 'dashboard',
        };

        return [preg_replace('/[^a-z0-9-]/i', '', $family).'.'.(self::VERBS[$method] ?? strtolower($method)), $refused];
    }

    /** Whether SQL only looks. The pages run many such queries to draw themselves. In doubt the answer is no. */
    public static function reads(mixed $sql): bool
    {
        if (! is_string($sql)) {
            return false;
        }
        $text = preg_replace(['/--[^\n]*/', '#/\*.*?\*/#s', "/'(?:[^']|'')*'/"], [' ', ' ', "''"], $sql);
        foreach (explode(';', strtolower((string) $text)) as $statement) {
            $statement = trim($statement);
            if ($statement === '' || preg_match('/^(show|values|table|explain(?!\s+\(?\s*analy[sz]e))\b/', $statement) || preg_match('/^(set\s+(local\s+)?(search_path|statement_timeout|role)|begin|commit|rollback|start\s+transaction)\b/', $statement)) {
                continue;
            }
            if (! preg_match('/^(select|with)\b/', $statement) || preg_match('/\b(insert\s+into|update\s+\S+\s+set|delete\s+from|merge\s+into|nextval|setval|copy|pgmq\s*\.\s*(?!list_queues|metrics))\b/', $statement)
                || preg_match('/\b(cron|net|vault)\s*\.\s*(schedule|unschedule|alter_job|http_\w+|create_secret|update_secret)\b/', $statement)) {
                return false;
            }
        }

        return true;
    }

    /** @param ?array{id:string,email:?string,role:int} $actor */
    public function add(?array $actor, string $action, array $detail, string $method, string $path, int $status, ?string $project, string $ip): void
    {
        $db = $this->first->db;
        $table = $this->first->table('socket.audit');
        if ($action === 'keys.view' && $db->value("select count(*) from {$table} where action = 'keys.view' and actor_id = ? and project_ref = ? and occurred_at > ?", [$actor['id'] ?? '', $project ?? '', Time::in(-600)]) > 0) {
            return; // the pages read the keys often: one line per person and project every ten minutes
        }
        $clip = fn (?string $value, int $max) => $value === null ? null : mb_substr(mb_scrub($value), 0, $max);
        $db->run("insert into {$table} (occurred_at, actor_id, actor_email, actor_role, action, method, path, status, project_ref, ip, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
            Time::now(), $clip($actor['id'] ?? null, 100), $clip($actor['email'] ?? null, 254), self::ROLES[$actor['role'] ?? 0] ?? null, $clip($action, 100), $clip($method, 10), $clip('/api'.$path, 500), $status, $clip($project, 100), $clip($ip, 100), json_encode((object) $detail, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE),
        ]);
    }

    /** @return array the shape that the pages read */
    public function list(?string $actor, ?string $from, ?string $to): array
    {
        $time = fn (?string $text, int $else) => gmdate('Y-m-d H:i:s', strtotime((string) $text) ?: $else);
        $where = 'occurred_at >= ? and occurred_at <= ?';
        $params = [$time($from, time() - 86_400), $time($to, time() + 60)];
        if ($actor !== null) {
            $where .= ' and actor_id = ?';
            $params[] = $actor;
        }
        $rows = $this->first->db->all("select * from {$this->first->table('socket.audit')} where {$where} order by occurred_at desc, id desc limit 1000", $params);

        return ['result' => array_map($this->show(...), $rows), 'retention_period' => self::DAYS];
    }

    public function tidy(): void
    {
        $this->first->db->exec("delete from {$this->first->table('socket.audit')} where occurred_at < ?", [Time::in(-self::DAYS * 86_400)]);
    }

    private function show(array $row): array
    {
        $detail = json_decode($row['detail'] ?? '{}', true) ?: [];
        $ref = $row['project_ref'];

        return [
            'occurred_at' => Time::zulu($row['occurred_at']),
            'action' => ['name' => self::label($row['action'], $detail), 'metadata' => [array_filter(['event' => $row['action'], 'method' => $row['method'], 'route' => $row['path'], 'status' => $row['status'] === null ? null : (int) $row['status']], fn ($value) => $value !== null) + $detail]],
            'actor' => ['id' => $row['actor_id'] ?? '', 'type' => $row['actor_id'] === null ? 'unknown' : 'user', 'metadata' => [array_filter(['email' => $row['actor_email'], 'ip' => $row['ip'], 'role' => $row['actor_role']], fn ($value) => $value !== null)]],
            'target' => ['description' => $row['path'] ?? $row['action'], 'metadata' => ['org_slug' => 'default-org-slug', 'project_ref' => $ref, 'ref' => $ref, 'slug' => 'default-org-slug']],
        ];
    }

    private static function label(string $action, array $detail): string
    {
        $member = $detail['member'] ?? 'a member';
        $label = match ($action) {
            'sign_in' => 'Signed in',
            'sign_in.failed' => isset($detail['login']) ? "Sign-in failed for \"{$detail['login']}\"" : (($detail['step'] ?? '') === 'code' ? 'Sign-in failed: wrong code' : 'Sign-in failed'),
            'sign_out' => 'Signed out', 'member.invite' => "Invited {$member}", 'member.invite_revoke' => "Took back an invitation", 'member.join' => 'Joined the organization',
            'member.role' => 'Made '.$member.' '.($detail['role'] ?? 'another role'), 'member.remove' => "Removed {$member}",
            'password.change' => 'Changed their password', 'two_step.on' => 'Turned on two-step sign-in', 'two_step.off' => 'Turned off two-step sign-in',
            'keys.view' => 'Viewed the API keys', 'sql.run' => 'Ran SQL that changes something', 'database.import' => 'Imported a database file', 'profile.update' => 'Changed their profile',
            'token.sql' => 'Ran SQL with an access token', 'tool.call' => 'An AI tool used '.($detail['tool'] ?? 'a tool'),
            'backups.create' => 'Started a backup', 'backups.delete' => 'Deleted a backup', 'backups.restore' => 'Restored a backup', 'backups.undo' => 'Undid a restore', 'backups.keep' => 'Removed the data from before a restore', 'backups.view' => 'Downloaded a backup',
            default => null,
        };
        if ($label === null) {
            [$thing, $verb] = explode('.', $action, 2) + [1 => ''];
            $verbs = ['create' => 'Added to', 'update' => 'Changed', 'delete' => 'Deleted from'];
            $label = isset($verbs[$verb]) ? $verbs[$verb].' '.(self::THINGS[$thing] ?? $thing) : $action;
        }

        return isset($detail['refused']) ? 'Refused: '.lcfirst($label) : (isset($detail['failed']) && $action !== 'sign_in.failed' ? 'Did not work: '.lcfirst($label) : $label);
    }
}
