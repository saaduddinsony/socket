<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Seal;

/**
 * Sends a project's address and keys to an app on Vercel as environment variables, under the names that
 * Supabase's integration uses. SUPABASE_JWT_SECRET is left out on purpose: it can sign a key for anyone, and
 * an app does not need it. The access token is sealed in the project's settings, and comes into no backup
 * and no branch.
 */
final class Vercel
{
    private const API = 'https://api.vercel.com';

    private const TARGETS = ['production', 'preview', 'development'];

    public function __construct(private Project $project) {}

    // ------------------------------------------------------------------ what the page shows

    public function view(): array
    {
        $saved = $this->saved();
        $link = $saved['link'] ?? null;
        $variables = $this->variables($link['publicPrefix'] ?? 'NEXT_PUBLIC_');

        return [
            'connected' => $saved !== null, 'account' => $saved['account'] ?? null, 'teamName' => $saved['teamName'] ?? null,
            'variables' => array_map(fn ($one) => ['key' => $one['key'], 'secret' => $one['secret']], $variables),
            'problem' => self::hidden($this->project->url(), 'An app on Vercel'), 'database' => false,
            'link' => $link === null ? null : ['variables' => array_column($link['variables'], 'key'), 'upToDate' => hash_equals($this->print($variables, $link['projectId']), $link['fingerprint'])] + array_diff_key($link, ['fingerprint' => 1]),
        ];
    }

    /** Why somebody on the internet could never reach this address, or null when it may work */
    public static function hidden(string $url, string $who): ?string
    {
        $at = parse_url($url) ?: [];
        $host = strtolower($at['host'] ?? '');
        if ($host === 'localhost' || ! str_contains($host, '.') || preg_match('/\.(local|internal|localhost|test)$/D', $host) || str_starts_with($host, '[') || (filter_var($host, FILTER_VALIDATE_IP) !== false && ! Outside::open($host))) {
            return "{$who} cannot reach ".($host === '' ? 'this server' : $host).' from the internet.';
        }

        return ($at['scheme'] ?? '') === 'https' ? null : "{$who} needs an address that starts with https://. Give the server a domain with a certificate first.";
    }

    /** @return list<array{key:string,value:string,secret:bool}> */
    private function variables(string $prefix): array
    {
        $found = [];
        $server = function (string $key, string $value) use (&$found) {
            $found[] = ['key' => $key, 'value' => $value, 'secret' => true];
        };
        // Every visitor of the app knows these anyway, so they also go under a name that reaches the browser
        $everybody = function (string $key, string $value) use (&$found, $prefix) {
            foreach (array_unique([$key, $prefix.$key]) as $name) {
                $found[] = ['key' => $name, 'value' => $value, 'secret' => false];
            }
        };
        $newest = function (string $type): ?string {
            $rows = (new Own($this->project))->all('socket.api_keys', ['type' => $type], 'inserted_at');
            $row = end($rows);

            return $row === false ? null : Seal::open($this->project, "api-key:{$row['id']}", $row['key_sealed']);
        };
        $config = $this->project->config;
        $everybody('SUPABASE_URL', $this->project->url());
        $found[] = ['key' => 'SUPABASE_PROJECT_REF', 'value' => Project::letters($this->project->ref()), 'secret' => false];
        $everybody('SUPABASE_ANON_KEY', $config['anon_key']);
        $server('SUPABASE_SERVICE_ROLE_KEY', $config['service_key']);
        // Newer templates read only these two names. The first keys do the same work under them.
        $everybody('SUPABASE_PUBLISHABLE_KEY', $newest('publishable') ?? $config['anon_key']);
        $server('SUPABASE_SECRET_KEY', $newest('secret') ?? $config['service_key']);

        return $found;
    }

    /** Tells whether the keys changed since they were sent, and nothing about them */
    private function print(array $variables, string $salt): string
    {
        $lines = array_map(fn ($one) => "{$one['key']}={$one['value']}", $variables);
        sort($lines);

        return hash_hmac('sha256', implode("\n", $lines), $salt);
    }

    // ------------------------------------------------------------------ connecting

    private function saved(): ?array
    {
        return $this->project->settings['vercel'] ?? null;
    }

    private function save(?array $values): void
    {
        $this->project->host->refresh($this->project);
        $this->project->host->saveSettings($this->project, array_diff_key($this->project->settings, ['vercel' => 1]) + ($values === null ? [] : ['vercel' => $values]));
    }

    private static function token(mixed $token): string
    {
        $token = is_string($token) ? trim($token) : '';

        return preg_match('/^[A-Za-z0-9_-]{20,200}$/D', $token) ? $token : throw new Fail(400, 'refused', 'Paste the access token as Vercel showed it.');
    }

    /** @return list<array{id:string,name:?string,slug:string}> the teams that a token reaches. The token is not saved by this. */
    public function teams(mixed $token): array
    {
        $teams = $this->call(['token' => self::token($token), 'team' => null], 'GET', '/v2/teams', ['limit' => '100'])['teams'] ?? [];

        return array_values(array_map(fn ($team) => ['id' => (string) ($team['id'] ?? ''), 'name' => $team['name'] ?? null, 'slug' => (string) ($team['slug'] ?? '')], array_filter(is_array($teams) ? $teams : [], fn ($one) => is_array($one))));
    }

    public function connect(mixed $token, mixed $team): void
    {
        $token = self::token($token);
        $team = is_string($team) && $team !== '' ? $team : null;
        $teams = array_column($this->teams($token), null, 'id');
        if ($team !== null && ! isset($teams[$team])) {
            throw new Fail(400, 'refused', 'This access token does not reach that team.');
        }
        try {
            $account = $this->call(['token' => $token, 'team' => null], 'GET', '/v2/user')['user']['username'] ?? null;
        } catch (Fail) {
            // A token limited to a team may not read its owner
            $account = null;
        }
        $was = $this->saved();
        $this->save([
            'token' => Seal::close($this->project, 'vercel', $token), 'account' => is_string($account) && $account !== '' ? $account : 'Vercel account', 'teamId' => $team, 'teamName' => $team === null ? null : ($teams[$team]['name'] ?: $teams[$team]['slug']),
        ] + (isset($was['link']) && $was['teamId'] === $team ? ['link' => $was['link']] : []));
    }

    /** @return array{token:string,team:?string} */
    private function connection(): array
    {
        $saved = $this->saved() ?? throw new Fail(409, 'refused', 'Connect a Vercel account first.');

        return ['token' => Seal::open($this->project, 'vercel', $saved['token']) ?? throw new Fail(409, 'refused', 'The saved token cannot be read any more. Connect again with a new one.'), 'team' => $saved['teamId']];
    }

    /** @return list<array{id:string,name:string,framework:?string}> */
    public function projects(string $search): array
    {
        $projects = $this->call($this->connection(), 'GET', '/v9/projects', ['limit' => '50'] + ($search === '' ? [] : ['search' => mb_substr($search, 0, 100)]))['projects'] ?? [];

        return array_values(array_map(fn ($one) => ['id' => (string) ($one['id'] ?? ''), 'name' => (string) ($one['name'] ?? ''), 'framework' => $one['framework'] ?? null], array_filter(is_array($projects) ? $projects : [], fn ($one) => is_array($one))));
    }

    // ------------------------------------------------------------------ sending

    /** @return ?list<string> the variables that somebody else set there, when it has to be asked about them first */
    public function send(array $asked): ?array
    {
        $to = $this->connection();
        $link = $this->saved()['link'] ?? null;
        if (($problem = self::hidden($this->project->url(), 'An app on Vercel')) !== null) {
            throw new Fail(400, 'refused', $problem);
        }
        $id = is_string($asked['projectId'] ?? null) && $asked['projectId'] !== '' ? $asked['projectId'] : ($link['projectId'] ?? throw new Fail(400, 'refused', 'Choose a Vercel project.'));
        $targets = array_values(array_intersect(self::TARGETS, is_array($asked['targets'] ?? null) ? $asked['targets'] : ($link['targets'] ?? [])));
        $targets !== [] || throw new Fail(400, 'refused', 'Choose at least one environment.');
        $prefix = is_string($asked['publicPrefix'] ?? null) ? trim($asked['publicPrefix']) : ($link['publicPrefix'] ?? 'NEXT_PUBLIC_');
        if ($prefix !== '' && ! preg_match('/^[A-Z][A-Z0-9_]{0,30}_$/D', $prefix)) {
            throw new Fail(400, 'refused', 'A prefix has capital letters, digits and underscores and ends with an underscore, such as NEXT_PUBLIC_.');
        }
        $there = $this->call($to, 'GET', '/v9/projects/'.rawurlencode($id));
        $id = (string) ($there['id'] ?? $id);
        $variables = $this->variables($prefix);
        $wanted = array_column($variables, 'key');
        $own = ($link['projectId'] ?? null) === $id ? array_column($link['variables'], 'id') : [];
        $covers = fn (array $one) => (array) ($one['target'] ?? []);
        $envs = $this->call($to, 'GET', '/v9/projects/'.rawurlencode($id).'/env')['envs'] ?? [];
        // A variable for one Git branch only stands beside these and is left alone
        $inTheWay = array_filter(is_array($envs) ? $envs : [], fn ($one) => is_array($one) && in_array($one['key'] ?? '', $wanted, true) && empty($one['gitBranch']) && array_intersect($covers($one), $targets) !== []);
        $foreign = array_filter($inTheWay, fn ($one) => ! in_array($one['id'] ?? '', $own, true));
        $names = function (array $ones): array {
            $names = array_values(array_unique(array_column($ones, 'key')));
            sort($names);

            return $names;
        };
        if ($foreign !== [] && ($asked['replace'] ?? null) !== true) {
            return $names($foreign);
        }
        // One that also covers an environment not chosen now would refuse a second one beside it
        $wider = array_filter($foreign, fn ($one) => array_diff($covers($one), $targets) !== []);
        if ($wider !== []) {
            throw new Fail(409, 'refused', implode(', ', $names($wider)).' at Vercel also cover an environment you did not choose. Choose that environment too, or split the variable at Vercel first.');
        }
        $answer = $this->call($to, 'POST', '/v10/projects/'.rawurlencode($id).'/env', ['upsert' => 'true'], array_map(fn ($one) => [
            'key' => $one['key'], 'value' => $one['value'], 'type' => $one['secret'] ? 'sensitive' : 'plain', 'visibility' => $one['secret'] ? 'secret' : 'config', 'target' => $targets, 'comment' => 'Sent by Socket',
        ], $variables));
        $created = $answer['created'] ?? [];
        $now = array_map(fn ($one) => ['id' => (string) ($one['id'] ?? ''), 'key' => (string) ($one['key'] ?? '')], array_filter(array_is_list($created) ? $created : [$created], fn ($one) => is_array($one)));
        $failed = is_array($answer['failed'] ?? null) ? array_values($answer['failed']) : [];
        // Sent before under another prefix, or to another project
        $old = array_values(array_filter($link['variables'] ?? [], fn ($one) => ! in_array($one['id'], array_column($now, 'id'), true)));
        $left = match (true) {
            $old === [] => [],
            $failed === [] => $this->remove($to, $link['projectId'], $old),
            // What did not arrive this time is still Socket's from the time before
            $link['projectId'] === $id => $old,
            default => [],
        };
        $this->save(['link' => [
            'projectId' => $id, 'projectName' => (string) ($there['name'] ?? $id), 'targets' => $targets, 'publicPrefix' => $prefix, 'variables' => [...$now, ...$left],
            'sentAt' => gmdate('Y-m-d\TH:i:s.000\Z'), 'fingerprint' => $failed === [] ? $this->print($variables, $id) : '',
        ]] + $this->saved());
        if ($failed !== []) {
            throw new Fail(502, 'refused', 'Vercel saved '.count($now).' of '.count($variables).' variables. The first problem: '.self::short($failed[0]['error']['message'] ?? 'no reason given'));
        }

        return null;
    }

    /** Takes variables away again. @return list<array{id:string,key:string}> the ones that could not be */
    private function remove(array $to, string $project, array $variables): array
    {
        return array_values(array_filter($variables, function ($one) use ($to, $project) {
            try {
                $this->call($to, 'DELETE', '/v9/projects/'.rawurlencode($project).'/env/'.rawurlencode($one['id']));
            } catch (Fail $error) {
                // Already gone is what was wanted
                return $error->status !== 404;
            }

            return false;
        }));
    }

    public function forget(bool $there): void
    {
        $saved = $this->saved();
        if ($there && isset($saved['link'])) {
            $left = $this->remove($this->connection(), $saved['link']['projectId'], $saved['link']['variables']);
            if ($left !== []) {
                $this->save(['link' => ['variables' => $left] + $saved['link']] + $saved);
                throw new Fail(502, 'refused', implode(', ', array_column($left, 'key')).' could not be removed at Vercel. Try again, or disconnect without removing them.');
            }
        }
        if ($saved !== null) {
            $this->save(null);
        }
    }

    private static function short(mixed $why): string
    {
        return is_string($why) && $why !== '' ? mb_substr($why, 0, 300) : 'no reason given';
    }

    /** @param array{token:string,team:?string} $to */
    private function call(array $to, string $method, string $path, array $query = [], ?array $body = null): array
    {
        $query += $to['team'] === null ? [] : ['teamId' => $to['team']];
        $url = rtrim(getenv('SOCKET_VERCEL_URL') ?: self::API, '/').$path.($query === [] ? '' : '?'.http_build_query($query, '', '&', PHP_QUERY_RFC3986));
        $answer = Outside::request($method, $url, ['authorization' => "Bearer {$to['token']}", 'accept' => 'application/json', 'content-type' => 'application/json', 'user-agent' => 'Socket'], $body === null ? null : json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), 30_000, 5_000_000, follow: false);
        if ($answer['status'] === 0) {
            throw new Fail(502, 'unreachable', 'This server could not reach Vercel. Check its internet access.');
        }
        $said = json_decode($answer['body'], true);
        if ($answer['status'] < 300) {
            return is_array($said) ? $said : [];
        }
        $why = self::short($said['error']['message'] ?? "HTTP {$answer['status']}");
        if (in_array($answer['status'], [401, 403], true)) {
            throw new Fail(400, 'refused', "Vercel refused the access token ({$why}). It may have expired or not cover this team. Connect again with a new one.");
        }
        throw new Fail($answer['status'] === 404 ? 404 : 400, 'refused', "Vercel answered: {$why}");
    }
}
