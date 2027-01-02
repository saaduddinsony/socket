<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Dashboard\Copilot\Definition;
use Socket\Core\Project;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;

/**
 * The record of who did what in the dashboard. It is kept with the first project, for the whole install.
 *
 * Only owners and administrators read it, and everybody the lines about themselves. But it lies in a database where
 * developers run SQL, and their tokens and AI tools too. So each line is sealed: in the table are its time and a mark for
 * the person that only Socket can work out. Values typed into SQL are in no line at all.
 */
final class Audit
{
    public const DAYS = 365;

    /** What the column `action` of a sealed line says */
    private const SEALED = 'sealed';

    private const SQL = 500;

    private const ROLES = [Who::OWNER => 'Owner', Who::ADMINISTRATOR => 'Administrator', Who::DEVELOPER => 'Developer', Who::READ_ONLY => 'Read-only'];

    /** Requests that change nothing worth recording */
    private const QUIET = [
        '#^/platform/(telemetry|notifications)(/|$)#',
        '#^/platform/storage/[^/]+/buckets/[^/]+/objects/(list|sign|sign-multi|download|public-url)$#',
        '#^/platform/projects/[^/]+/(api-keys/temporary|analytics/.*)$#',
        '#^/ai/#',
        '#^/platform/project-api/[^/]+/ai/#',
        '#^/platform/project-api/[^/]+/project-copilot/(sessions|changes)(/|$)#',
        '#^/self-hosted/gateway-check$#',
    ];

    private const VERBS = ['POST' => 'create', 'PUT' => 'update', 'PATCH' => 'update', 'DELETE' => 'delete'];

    private const THINGS = [
        'access-tokens' => 'an access token', 'company-sign-in' => 'company sign-in', 'auth' => 'the sign-in settings of the project', 'backups' => 'a backup', 'branches' => 'a branch', 'database' => 'the database', 'organization' => 'the organization',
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
            return self::reads($body['query'] ?? '') ? null : ['sql.run', ['sql' => $text('query', 20_000)] + $refused];
        }
        $named = match (true) {
            $path === '/self-hosted/sign-out' => ['sign_out', []],
            $path === '/self-hosted/updates' => ['update.start', ['version' => $text('version', 60)]],
            $path === '/self-hosted/password' => ['password.change', []],
            $path === '/self-hosted/oauth/authorize' => $text('decision') === 'allow' ? ['app.connect', ['app' => is_array($body['request'] ?? null) && is_string($body['request']['client_id'] ?? null) ? mb_substr($body['request']['client_id'], 0, 200) : '', 'access' => ($body['write'] ?? false) === true ? 'write' : 'read']] : ['', []],
            $path === '/self-hosted/oauth/connections' => ['app.disconnect', []],
            $path === '/self-hosted/two-step' && $method === 'DELETE' => ['two_step.off', []],
            $path === '/self-hosted/two-step' => $text('action') === 'confirm' ? ['two_step.on', []] : ['', []],
            (bool) preg_match('#^/platform/projects/[^/]+/signing-keys$#', $path) => ['signing_keys.'.(in_array($text('action'), Signing::ACTIONS, true) ? $text('action') : 'change'), []],
            (bool) preg_match('#^/platform/projects/[^/]+/branches/github(/sync|/approve)?$#', $path, $m) => [match ($m[1] ?? '') {
                '/sync' => '',
                '/approve' => 'pull_request.approve',
                default => $method === 'DELETE' ? 'github.disconnect' : 'github.connect',
            }, isset($m[1]) ? ['number' => (int) (is_numeric($body['number'] ?? null) ? $body['number'] : 0), 'commit' => $text('sha', 40)] : ['repo' => $text('repo', 200)]],
            (bool) preg_match('#^/platform/projects/[^/]+/integrations/stripe$#', $path) => [$method === 'DELETE' ? 'stripe.uninstall' : ($text('action') === 'sync' ? 'stripe.sync' : 'stripe.install'), []],
            (bool) preg_match('#^/platform/projects/[^/]+/integrations/vercel$#', $path) => [$method === 'DELETE' ? 'vercel.disconnect' : (['send' => 'vercel.send', 'connect' => 'vercel.connect'][$text('action')] ?? ''), []],
            (bool) preg_match('#^/platform/projects/[^/]+/integrations/cloudflare$#', $path) => [$method === 'DELETE' ? 'cloudflare.disconnect' : ($text('action') === 'purge' ? 'cloudflare.purge' : 'cloudflare.connect'), []],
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
        if ($action === 'keys.view' && $this->sawKeys($actor['id'] ?? '', $project)) {
            return; // the pages read the keys often: one line per person and project every ten minutes
        }
        $clip = fn (?string $value, int $max) => $value === null ? null : mb_substr(mb_scrub($value), 0, $max);
        $line = $this->clean([
            'actor_id' => $clip($actor['id'] ?? null, 100), 'actor_email' => $clip($actor['email'] ?? null, 254), 'actor_role' => self::ROLES[$actor['role'] ?? 0] ?? null, 'action' => $clip($action, 100),
            'method' => $clip($method, 10), 'path' => $clip('/api'.$path, 500), 'status' => $status, 'project_ref' => $clip($project, 100), 'ip' => $clip($ip, 100), 'detail' => $detail,
        ]);
        $this->first->db->run("insert into {$this->table()} (occurred_at, actor_id, action, detail) values (?, ?, ?, ?)", [Time::now(), $this->mark($line['actor_id']), self::SEALED, $this->close($line)]);
    }

    private function table(): string
    {
        return $this->first->table('socket.audit');
    }

    private function sawKeys(string $id, ?string $project): bool
    {
        foreach ($this->first->db->all("select * from {$this->table()} where actor_id = ? and occurred_at > ? order by id desc limit 300", [$this->mark($id), Time::in(-600)]) as $row) {
            $line = $this->open($row);
            if ($line !== null && $line['action'] === 'keys.view' && $line['project_ref'] === $project) {
                return true;
            }
        }

        return false;
    }

    // ------------------------------------------------------------------ what a line says, and what the table shows of it

    /** The same for the same person, and nobody else can work it out */
    private function mark(?string $id): ?string
    {
        return $id === null ? null : substr(Seal::code($this->first, 'activity log', $id), 0, 32);
    }

    private function close(array $line): string
    {
        return json_encode([self::SEALED => Seal::close($this->first, 'activity log', json_encode($line, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE))]);
    }

    /** @return ?array null for a line that was sealed by another installation */
    private function open(array $row): ?array
    {
        $detail = json_decode($row['detail'] ?? '{}', true) ?: [];
        if ($row['action'] !== self::SEALED) {
            // From before package 36
            return $this->clean(['detail' => $detail] + array_diff_key($row, ['id' => 1, 'occurred_at' => 1]));
        }
        $text = Seal::open($this->first, 'activity log', (string) ($detail[self::SEALED] ?? ''));

        return $text === null ? null : json_decode($text, true);
    }

    /** Takes out what nobody should find in a log: the values in SQL, a link that lets somebody in, and a password typed in place of a name */
    private function clean(array $line): array
    {
        if (is_string($line['detail']['sql'] ?? null)) {
            $line['detail']['sql'] = Definition::bare($line['detail']['sql'], self::SQL, isset($line['detail']['failed']) || (int) $line['status'] >= 400);
        }
        $login = $line['detail']['login'] ?? null;
        if (is_string($login) && filter_var($login, FILTER_VALIDATE_EMAIL) === false && ! in_array(mb_strtolower($login), array_map(mb_strtolower(...), $this->first->host?->members() ?? []), true)) {
            $line['detail']['login'] = 'a name that nobody here has';
        }
        $line['path'] = is_string($line['path'] ?? null) ? preg_replace('#/[0-9a-f]{40,}(?=/|$)#D', '/…', $line['path']) : null;

        return $line;
    }

    /** Seals the lines from before package 36. It takes as long as it may, and goes on with the next call. @return bool whether all are */
    public function seal(int $seconds): bool
    {
        $until = microtime(true) + $seconds;
        $db = $this->first->db;
        do {
            $some = $db->transaction(function () use ($db) {
                $rows = $db->all("select * from {$this->table()} where action <> ? order by id limit 200 for update", [self::SEALED]);
                foreach ($rows as $row) {
                    $line = $this->open($row);
                    $db->run("update {$this->table()} set actor_id = ?, actor_email = null, actor_role = null, action = ?, method = null, path = null, status = null, project_ref = null, ip = null, detail = ? where id = ?", [$this->mark($line['actor_id']), self::SEALED, $this->close($line), $row['id']]);
                }

                return count($rows);
            });
        } while ($some === 200 && microtime(true) < $until);

        return $some < 200;
    }

    /** @return array the shape that the pages read */
    public function list(?string $actor, ?string $from, ?string $to): array
    {
        $time = fn (?string $text, int $else) => gmdate('Y-m-d H:i:s', strtotime((string) $text) ?: $else);
        $where = 'occurred_at >= ? and occurred_at <= ?';
        $params = [$time($from, time() - 86_400), $time($to, time() + 60)];
        if ($actor !== null) {
            $where .= ' and (actor_id = ? or (actor_id = ? and action <> ?))';
            array_push($params, $this->mark($actor), $actor, self::SEALED);
        }
        $rows = $this->first->db->all("select * from {$this->table()} where {$where} order by occurred_at desc, id desc limit 1000", $params);

        return ['result' => array_map(fn ($row) => $this->show($row['occurred_at'], $this->open($row) ?? ['actor_id' => null, 'actor_email' => null, 'actor_role' => null, 'action' => 'unreadable', 'method' => null, 'path' => null, 'status' => null, 'project_ref' => null, 'ip' => null, 'detail' => []]), $rows), 'retention_period' => self::DAYS];
    }

    public function tidy(): void
    {
        $this->first->db->exec("delete from {$this->table()} where occurred_at < ?", [Time::in(-self::DAYS * 86_400)]);
        $this->seal(5);
    }

    private function show(string $at, array $row): array
    {
        $detail = $row['detail'];
        $ref = $row['project_ref'];

        return [
            'occurred_at' => Time::zulu($at),
            'action' => ['name' => self::label($row['action'], $detail), 'metadata' => [array_filter(['event' => $row['action'], 'method' => $row['method'], 'route' => $row['path'], 'status' => $row['status'] === null ? null : (int) $row['status']], fn ($value) => $value !== null) + $detail]],
            'actor' => ['id' => $row['actor_id'] ?? '', 'type' => $row['actor_id'] === null ? 'unknown' : 'user', 'metadata' => [array_filter(['email' => $row['actor_email'], 'ip' => $row['ip'], 'role' => $row['actor_role']], fn ($value) => $value !== null)]],
            'target' => ['description' => $row['path'] ?? $row['action'], 'metadata' => ['org_slug' => 'default-org-slug', 'project_ref' => $ref, 'ref' => $ref, 'slug' => 'default-org-slug']],
        ];
    }

    private static function label(string $action, array $detail): string
    {
        $member = $detail['member'] ?? 'a member';
        $label = match ($action) {
            'sign_in' => ($detail['via'] ?? '') === 'company' ? 'Signed in with the company' : 'Signed in',
            'company_sign_in.connect' => 'Connected a provider for company sign-in', 'company_sign_in.removed' => 'Removed the provider for company sign-in', 'company_sign_in.owners_on' => 'Let company sign-in open the logins of owners and administrators', 'company_sign_in.owners_off' => 'Closed the logins of owners and administrators to company sign-in', 'company_sign_in.let_in' => 'Let another company account open a login', 'company_sign_in.turned_away' => 'Turned away another company account for a login', 'company_sign_in.tested' => 'Tried the provider for company sign-in',
            'company_sign_in.domain_rule' => 'Let in addresses of '.($detail['domain'] ?? 'a domain').' with company sign-in', 'company_sign_in.domain_rule_removed' => 'Took away the company sign-in rule for '.($detail['domain'] ?? 'a domain'),
            'sign_in.failed' => ($detail['via'] ?? '') === 'company' ? 'Sign-in with the company failed' : (isset($detail['login']) ? "Sign-in failed for \"{$detail['login']}\"" : (($detail['step'] ?? '') === 'code' ? 'Sign-in failed: wrong code' : 'Sign-in failed')),
            'update.start' => 'Started the update to '.($detail['version'] ?? 'a new version'), 'sign_out' => 'Signed out', 'member.invite' => "Invited {$member}", 'member.invite_revoke' => "Took back an invitation", 'member.join' => 'Joined the organization',
            'member.role' => 'Made '.$member.' '.($detail['role'] ?? 'another role'), 'member.remove' => "Removed {$member}",
            'password.change' => 'Changed their password', 'two_step.on' => 'Turned on two-step sign-in', 'two_step.off' => 'Turned off two-step sign-in',
            'keys.view' => 'Viewed the API keys', 'sql.run' => 'Ran SQL that changes something', 'database.import' => 'Imported a database file', 'profile.update' => 'Changed their profile',
            'app.connect' => 'Connected an app to a project', 'app.disconnect' => 'Disconnected an app',
            'token.sql' => 'Ran SQL with an access token', 'tool.call' => 'An AI tool used '.($detail['tool'] ?? 'a tool'),
            'github.connect' => 'Connected a GitHub repository for pull requests', 'github.disconnect' => 'Disconnected the GitHub repository', 'pull_request.approve' => 'Let the SQL of a pull request run on a branch',
            'stripe.install' => 'Connected Stripe', 'stripe.uninstall' => 'Removed Stripe and its data from the project', 'stripe.sync' => 'Started a copy of the data at Stripe',
            'vercel.connect' => 'Connected Vercel', 'vercel.disconnect' => 'Disconnected Vercel', 'vercel.send' => 'Sent the address and keys of the project to Vercel',
            'cloudflare.connect' => 'Connected Cloudflare', 'cloudflare.disconnect' => 'Disconnected Cloudflare', 'cloudflare.purge' => 'Cleared the Cloudflare cache',
            'signing_keys.prepare' => 'Prepared a new signing secret', 'signing_keys.switch' => 'Switched to the new signing secret', 'signing_keys.retire' => 'Ended the old signing secret', 'signing_keys.undo' => 'Went one step back with the signing secret',
            'signing_keys.replace' => 'Replaced the signing secret at once', 'signing_keys.pair' => 'Made a key pair for sign-in tokens', 'signing_keys.pair_stop' => 'Stopped the key pair for sign-in tokens', 'signing_keys.pair_end' => 'Ended the earlier key pairs for sign-in tokens',
            'backups.create' => 'Started a backup', 'backups.delete' => 'Deleted a backup', 'backups.restore' => 'Restored a backup', 'backups.undo' => 'Undid a restore', 'backups.keep' => 'Removed the data from before a restore', 'backups.view' => 'Downloaded a backup',
            'unreadable' => 'A line that only another installation can read',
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
