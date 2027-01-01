<?php

namespace App\Dashboard;

use App\Socket\Projects;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Seal;

/**
 * A branch for each open pull request of a GitHub repository.
 *
 * Once a minute Socket asks GitHub for the open pull requests. A new one gets a branch called "pr-<number>",
 * and the SQL files it adds to the migrations folder run there. The result goes to the pull request as a
 * commit status. When it is closed or merged, the branch goes. GitHub never calls Socket.
 *
 * Nothing of a pull request runs until an administrator says yes to that very commit. On MySQL and MariaDB a
 * project can let pull requests from the repository's own branches run without it. On Postgres it cannot: a
 * script there runs as the database user that owns the project too, and a superuser runs none at all.
 *
 * The branch starts without the project's rows, users and files, and nothing here changes the project.
 */
final class PullRequests
{
    private const API = 'https://api.github.com';

    private const FOLDER = 'supabase/migrations';

    private const EVERY = 55;

    /** A pull request with more new SQL files than this is refused, not half applied */
    private const FILES = 200;

    private const FILE_SIZE = 5 * 1024 * 1024;

    private const MOST = 20;

    public function __construct(private Projects $projects, private Branches $branches) {}

    public function answer(string $method, string $of, string $path, array $body): ?Reply
    {
        $project = $this->projects->find($of) ?? throw new Fail(404, 'not_found', 'Project not found');
        app()->instance('socket.ref', $of);

        return match ("{$method} {$path}") {
            'GET /github' => Reply::json(['settings' => $this->show($project), 'branches' => $this->list($of), 'default_migrations_path' => self::FOLDER]),
            'PUT /github' => Reply::json(['settings' => $this->connect($project, $body)]),
            'DELETE /github' => $this->forget($project),
            'POST /github/sync' => Reply::json($this->check($project, false)),
            'POST /github/approve' => $this->approve($project, $body['number'] ?? null, $body['sha'] ?? null),
            default => null,
        };
    }

    // ------------------------------------------------------------------ the connection

    private function settings(Project $project): ?array
    {
        return $project->settings['pulls'] ?? null;
    }

    private function save(Project $project, ?array $values): void
    {
        $project->host->refresh($project);
        $project->host->saveSettings($project, array_diff_key($project->settings, ['pulls' => 1]) + ($values === null ? [] : ['pulls' => $values]));
    }

    /** What the last check found. It changes every minute, so it is not among the settings. */
    private function state(Project $project, ?array $change = null): array
    {
        $path = $project->path('pulls.json');
        $state = (json_decode((string) @file_get_contents($path), true) ?: []) + ['waiting' => [], 'last_checked_at' => null, 'last_error' => null];
        if ($change !== null) {
            $state = $change + $state;
            file_put_contents($path, json_encode($state, JSON_INVALID_UTF8_SUBSTITUTE), LOCK_EX);
        }

        return $state;
    }

    private function show(Project $project): ?array
    {
        $saved = $this->settings($project);

        return $saved === null ? null : ['project_ref' => $project->ref(), 'has_token' => true] + array_diff_key($saved, ['token' => 1, 'approvals' => 1]) + $this->state($project);
    }

    /** The token opens only for the repository, the folder and the rule that it was saved with */
    private static function purpose(array $of): string
    {
        return 'github:'.json_encode([strtolower($of['repo']), $of['migrations_path'], $of['auto_run_own']]);
    }

    private function token(Project $project, array $saved): string
    {
        return Seal::open($project, self::purpose($saved), $saved['token']) ?? throw new Fail(409, 'refused', 'The saved access token cannot be read. Enter it again and save.');
    }

    private function isBranch(string $ref): bool
    {
        return isset(array_column($this->projects->all(), null, 'ref')[$ref]['branch']);
    }

    /** Why this database must not run the SQL of a pull request at all, or null */
    private static function unsafe(Project $project): ?string
    {
        return $project->db->mysql || ! $project->db->value('select rolsuper from pg_roles where rolname = current_user') ? null
            : 'Socket uses a superuser of Postgres on this server. The SQL of a pull request could do everything there, so none is run. Give Socket a database user without these rights first.';
    }

    private function connect(Project $project, array $asked): array
    {
        if ($this->isBranch($project->ref())) {
            throw new Fail(400, 'is_branch', 'This is a branch. Connect the repository on its project.');
        }
        if (($why = self::unsafe($project)) !== null) {
            throw new Fail(409, 'refused', $why);
        }
        $now = $this->settings($project);
        $repo = trim(is_string($asked['repo'] ?? null) ? $asked['repo'] : ($now['repo'] ?? ''));
        if (! preg_match('#^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$#D', $repo) || in_array(explode('/', $repo)[1], ['.', '..'], true)) {
            throw new Fail(400, 'refused', 'Write the repository as owner/name, for example acme/shop.');
        }
        $folder = trim(is_string($asked['migrations_path'] ?? null) ? $asked['migrations_path'] : ($now['migrations_path'] ?? ''), " \n\r\t/") ?: self::FOLDER;
        if (strlen($folder) > 200 || array_intersect(explode('/', $folder), ['', '.', '..']) !== []) {
            throw new Fail(400, 'refused', 'The migrations folder is not a valid path inside the repository.');
        }
        $most = $asked['max_branches'] ?? $now['max_branches'] ?? 3;
        if (! is_numeric($most) || (int) $most != $most || $most < 1 || $most > self::MOST) {
            throw new Fail(400, 'refused', 'The number of branches is a whole number from 1 to '.self::MOST.'.');
        }
        // A yes was given for a commit of one repository. It does not carry over to another.
        $same = $now !== null && strcasecmp($now['repo'], $repo) === 0;
        $alone = isset($asked['auto_run_own']) ? $asked['auto_run_own'] === true : ($same && $now['auto_run_own']);
        if ($alone && ! $project->db->mysql) {
            throw new Fail(400, 'refused', 'On Postgres every pull request asks first: its SQL runs as the database user that also owns this project.');
        }
        $token = is_string($asked['token'] ?? null) ? trim($asked['token']) : '';
        $token = $token !== '' ? $token : ($now === null ? throw new Fail(400, 'refused', 'An access token for the repository is needed.') : $this->token($project, $now));
        if (! preg_match('/^[\x21-\x7e]{10,500}$/D', $token)) {
            throw new Fail(400, 'refused', 'This is not an access token.');
        }
        // Saved only when GitHub really shows the repository to this token
        try {
            $this->github($token, self::at($repo));
        } catch (Fail $fail) {
            throw new Fail(400, 'refused', $fail->getMessage());
        }
        $saved = [
            'repo' => $repo, 'migrations_path' => $folder, 'enabled' => isset($asked['enabled']) ? $asked['enabled'] === true : ($now['enabled'] ?? true), 'report_status' => isset($asked['report_status']) ? $asked['report_status'] === true : ($now['report_status'] ?? true),
            'auto_run_own' => $alone, 'max_branches' => (int) $most, 'approvals' => $same ? $now['approvals'] : [],
        ];
        $this->save($project, ['token' => Seal::close($project, self::purpose($saved), $token)] + $saved);
        $this->state($project, ['waiting' => $same ? $this->state($project)['waiting'] : [], 'last_error' => null]);

        return $this->show($project);
    }

    /** The branches that exist stay until somebody deletes them */
    private function forget(Project $project): Reply
    {
        $this->save($project, null);
        @unlink($project->path('pulls.json'));

        return Reply::json(['settings' => null]);
    }

    // ------------------------------------------------------------------ GitHub

    private static function at(string $repo): string
    {
        return '/repos/'.implode('/', array_map(rawurlencode(...), explode('/', $repo)));
    }

    /** @return mixed the decoded answer, or its text when a file was asked for */
    private function github(string $token, string $path, ?array $send = null, bool $file = false): mixed
    {
        // Another address is for GitHub Enterprise Server: https://<host>/api/v3
        $answer = Outside::request($send === null ? 'GET' : 'POST', rtrim(getenv('SOCKET_GITHUB_API_URL') ?: self::API, '/').$path, [
            'accept' => $file ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', 'authorization' => "Bearer {$token}", 'x-github-api-version' => '2022-11-28', 'user-agent' => 'socket-branches',
        ] + ($send === null ? [] : ['content-type' => 'application/json']), $send === null ? null : json_encode($send, JSON_INVALID_UTF8_SUBSTITUTE), 20_000, $file ? self::FILE_SIZE : 30_000_000);
        if ($answer['status'] === 0) {
            throw $file && strlen($answer['body']) > self::FILE_SIZE ? new Fail(400, 'too_large', 'It is larger than 5 MB.') : new Fail(502, 'github', 'GitHub could not be reached from this server.');
        }
        if ($answer['status'] >= 300) {
            throw new Fail(502, 'github', [
                401 => 'GitHub refused the access token.', 403 => 'GitHub refused the request: the token lacks a permission, or too many requests were made.',
                404 => 'GitHub does not show this repository to the token.',
            ][$answer['status']] ?? "GitHub answered {$answer['status']}.");
        }
        if ($file) {
            return $answer['body'];
        }
        $said = json_decode($answer['body'], true);

        return is_array($said) ? $said : throw new Fail(502, 'github', 'GitHub sent an answer that cannot be read.');
    }

    /** @return array<int,array{number:int,title:string,url:string,author:string,ref:string,sha:string,base:string,own:bool}> the open ones, oldest first */
    private function open(array $saved, string $token): array
    {
        $open = [];
        for ($page = 1; $page <= 3; $page++) {
            $some = $this->github($token, self::at($saved['repo'])."/pulls?state=open&sort=created&direction=asc&per_page=100&page={$page}");
            foreach ($some as $one) {
                $head = $one['head'] ?? [];
                if (! is_int($one['number'] ?? null) || ! is_string($head['sha'] ?? null) || ! is_string($one['base']['sha'] ?? null)) {
                    throw new Fail(502, 'github', 'GitHub sent an answer that cannot be read.');
                }
                // A branch in the repository itself was pushed by somebody who may write there. A fork can be anybody's.
                $open[$one['number']] = ['number' => $one['number'], 'title' => mb_substr((string) ($one['title'] ?? ''), 0, 300), 'url' => (string) ($one['html_url'] ?? ''), 'author' => mb_substr((string) ($one['user']['login'] ?? ''), 0, 100),
                    'ref' => (string) ($head['ref'] ?? ''), 'sha' => $head['sha'], 'base' => $one['base']['sha'], 'own' => is_string($head['repo']['full_name'] ?? null) && strcasecmp($head['repo']['full_name'], $saved['repo']) === 0];
            }
            if (count($some) < 100) {
                break;
            }
        }

        return $open;
    }

    /** A token that may only read must not stop the work */
    private function report(array $saved, string $token, string $sha, string $state, string $text): void
    {
        if ($saved['report_status']) {
            try {
                $this->github($token, self::at($saved['repo']).'/statuses/'.rawurlencode($sha), ['state' => $state, 'context' => 'Socket branch', 'description' => mb_substr($text, 0, 140)]);
            } catch (Fail) {
            }
        }
    }

    // ------------------------------------------------------------------ what to do

    private static function may(array $pull, array $saved): bool
    {
        return ($saved['approvals'][$pull['number']] ?? null) === $pull['sha'] || ($saved['auto_run_own'] && $pull['own']);
    }

    /**
     * Worked out without touching anything.
     *
     * @param  array<int,array>  $open
     * @param  array<int,array{status:string,state:?array}>  $branches
     * @return array{create:list<int>,apply:list<int>,gone:list<int>,waiting:array<int,string>}
     */
    public static function plan(array $open, array $branches, array $saved): array
    {
        $plan = ['create' => [], 'apply' => [], 'gone' => array_keys(array_diff_key($branches, $open)), 'waiting' => []];
        // A branch that is about to go still holds its place until it is gone
        $room = $saved['max_branches'] - count($branches);
        foreach ($open as $number => $pull) {
            $may = self::may($pull, $saved);
            if (! isset($branches[$number])) {
                if (! $may) {
                    $plan['waiting'][$number] = 'approval';
                } elseif ($room-- > 0) {
                    $plan['create'][] = $number;
                } else {
                    $plan['waiting'][$number] = 'limit';
                }
            } elseif ($branches[$number]['status'] === 'MIGRATIONS_PASSED' && ($branches[$number]['state']['sha'] ?? null) !== $pull['sha']) {
                $may ? $plan['apply'][] = $number : $plan['waiting'][$number] = 'approval';
            }
        }

        return $plan;
    }

    /**
     * The SQL files that a pull request adds directly in the migrations folder, in the order they run, and the
     * ones that changed after they had run.
     *
     * @return array{list<string>,list<string>}
     */
    public static function files(array $compared, string $folder, array $done): array
    {
        $run = $changed = [];
        foreach ($compared as $file) {
            $name = is_string($file['filename'] ?? null) ? $file['filename'] : '';
            if (! str_starts_with($name, "{$folder}/") || ! str_ends_with(strtolower($name), '.sql') || str_contains(substr($name, strlen($folder) + 1), '/')) {
                continue;
            }
            if (in_array($name, $done, true)) {
                in_array($file['status'] ?? '', ['modified', 'changed'], true) && $changed[] = $name;
            } elseif (in_array($file['status'] ?? '', ['added', 'renamed', 'copied'], true)) {
                $run[] = $name;
            }
        }
        sort($run, SORT_STRING);
        sort($changed, SORT_STRING);

        return [$run, $changed];
    }

    private function list(string $of): array
    {
        $list = $this->branches->ofPullRequests($of);
        ksort($list);

        return array_values(array_map(fn ($one) => ['project_ref' => $one['ref']] + array_diff_key($one, ['ref' => 1]), $list));
    }

    // ------------------------------------------------------------------ doing it

    /** Called once a minute */
    public function tick(): void
    {
        foreach ($this->projects->all() as $entry) {
            if (isset($entry['branch'])) {
                continue;
            }
            $project = $this->projects->find($entry['ref']);
            $last = ($this->settings($project)['enabled'] ?? false) ? $this->state($project)['last_checked_at'] : false;
            if ($last === false || ($last !== null && strtotime($last) > time() - self::EVERY)) {
                continue;
            }
            app()->instance('socket.ref', $entry['ref']);
            try {
                $this->check($project, true);
            } catch (Fail) {
                // The page shows it
            }
        }
    }

    /** @param bool $patient whether nobody waits, so that a new branch is made at once and not after the answer */
    private function check(Project $project, bool $patient): array
    {
        $saved = $this->settings($project) ?? throw new Fail(400, 'refused', 'No repository is connected to this project.');
        $lock = "branch:pulls:{$project->ref()}";
        if (! $project->db->lock($lock)) {
            throw new Fail(409, 'busy', 'A check is already running.');
        }
        @set_time_limit(0);
        ignore_user_abort(true);
        try {
            $done = $this->work($project, $saved, $patient);
            $this->state($project, ['last_checked_at' => gmdate('c'), 'last_error' => $done['errors'] === [] ? null : mb_substr(implode("\n", $done['errors']), 0, 2000)]);

            return $done;
        } catch (\Throwable $error) {
            $this->state($project, ['last_checked_at' => gmdate('c'), 'last_error' => mb_substr($error->getMessage(), 0, 2000)]);
            throw $error instanceof Fail ? $error : new Fail(500, 'failed', $error->getMessage());
        } finally {
            $project->db->unlock($lock);
        }
    }

    /** @return array{created:int,applied:int,removed:int,errors:list<string>} */
    private function work(Project $project, array $saved, bool $patient): array
    {
        if (($why = self::unsafe($project)) !== null) {
            throw new Fail(409, 'refused', $why);
        }
        if (! $project->db->mysql) {
            // The database may have changed since this was saved
            $saved['auto_run_own'] = false;
        }
        $token = $this->token($project, $this->settings($project));
        $open = $this->open($saved, $token);
        $branches = $this->branches->ofPullRequests($project->ref());
        $plan = self::plan($open, $branches, $saved);
        $done = ['created' => 0, 'applied' => 0, 'removed' => 0, 'errors' => []];
        $try = function (int $number, string $what, \Closure $work) use (&$done) {
            try {
                $done[$what] += $work() === false ? 0 : 1;
            } catch (\Throwable $error) {
                $done['errors'][] = "#{$number}: {$error->getMessage()}";
            }
        };
        foreach ($plan['gone'] as $number) {
            $try($number, 'removed', function () use ($saved, $token, $number, $branches) {
                // Only when GitHub itself says that it is closed. A list that came back short must never delete a branch.
                if (($this->github($token, self::at($saved['repo'])."/pulls/{$number}")['state'] ?? null) !== 'closed') {
                    return false;
                }
                $this->branches->delete($branches[$number]['ref']);

                return true;
            });
        }
        // One new branch per check, and none while another is being made: a shared host gives little time
        $busy = array_filter($branches, fn ($one) => in_array($one['status'], ['CREATING_PROJECT', 'RUNNING_MIGRATIONS'], true)) !== [];
        foreach ($busy ? [] : array_slice($plan['create'], 0, 1) as $number) {
            $try($number, 'created', fn () => $this->make($project, $saved, $token, $open[$number], $patient));
        }
        foreach ($plan['apply'] as $number) {
            $try($number, 'applied', fn () => $this->apply($saved, $token, $open[$number], $branches[$number]));
        }
        // GitHub is told once per commit, not every minute
        $told = array_map(fn ($one) => "{$one['number']}:{$one['sha']}:{$one['reason']}", $this->state($project)['waiting']);
        $waiting = [];
        foreach ($plan['waiting'] as $number => $reason) {
            $one = array_intersect_key($open[$number], array_flip(['number', 'title', 'url', 'author', 'sha'])) + ['reason' => $reason];
            $waiting[] = $one;
            if (! in_array("{$number}:{$one['sha']}:{$reason}", $told, true)) {
                $this->report($saved, $token, $one['sha'], 'pending', $reason === 'approval' ? 'Waiting for a yes in the Socket dashboard before any SQL runs' : "Waiting: this project already has its {$saved['max_branches']} pull request branches");
            }
        }
        $this->state($project, ['waiting' => $waiting]);

        return $done;
    }

    private function make(Project $project, array $saved, string $token, array $pull, bool $now): void
    {
        try {
            $ref = $this->branches->create($project->ref(), "pr-{$pull['number']}", $pull['ref'], false, ['number' => $pull['number'], 'state' => ['title' => $pull['title'], 'url' => $pull['url']]], $now);
            $this->report($saved, $token, $pull['sha'], 'pending', 'A branch is being made on Socket');
        } catch (\Throwable $error) {
            $this->report($saved, $token, $pull['sha'], 'error', "No branch was made: {$error->getMessage()}");
            throw $error;
        }
    }

    private function apply(array $saved, string $token, array $pull, array $branch): void
    {
        $state = ['title' => $pull['title'], 'url' => $pull['url']] + ($branch['state'] ?? []);
        $state['applied'] ??= [];
        $keep = function (array $change) use (&$state, $branch) {
            $state = $change + $state;
            $this->projects->noteBranch($branch['ref'], ['pr' => ['number' => $branch['number'], 'state' => ['checked_at' => gmdate('c')] + $state]]);
        };
        $count = 0;
        try {
            $at = self::at($saved['repo']);
            $compared = $this->github($token, "{$at}/compare/".rawurlencode($pull['base']).'...'.rawurlencode($pull['sha']).'?per_page=100');
            [$run, $changed] = self::files(is_array($compared['files'] ?? null) ? $compared['files'] : [], $saved['migrations_path'], $state['applied']);
            if (count($run) > self::FILES) {
                throw new Fail(400, 'refused', 'The pull request adds more than '.self::FILES.' SQL files.');
            }
            $there = $this->projects->find($branch['ref']);
            foreach ($run as $file) {
                try {
                    $sql = $this->github($token, "{$at}/contents/".implode('/', array_map(rawurlencode(...), explode('/', $file))).'?ref='.rawurlencode($pull['sha']), null, true);
                } catch (Fail $fail) {
                    throw new Fail($fail->status, $fail->errorCode, "{$file}: {$fail->getMessage()}");
                }
                // Written down first: a file that never ends is stopped by the host, and must not run again every minute
                $keep(['sha' => $pull['sha'], 'changed' => $changed, 'error' => "{$file} was stopped by this server before it was done."]);
                @set_time_limit(300);
                try {
                    $there->db->mysql || $there->db->run("select set_config('statement_timeout', '5min', false)");
                    // One file, all of it or nothing
                    $there->engine()->script($sql);
                } catch (\Throwable $error) {
                    throw new Fail(400, 'refused', "{$file} failed: ".mb_substr($error->getMessage(), 0, 400));
                } finally {
                    $there->db->mysql || $there->db->run("select set_config('statement_timeout', '0', false)");
                }
                $count++;
                $keep(['applied' => [...$state['applied'], $file]]);
            }
            $keep(['sha' => $pull['sha'], 'changed' => $changed, 'error' => null]);
            $note = $changed === [] ? '' : '. '.count($changed).' file(s) changed after they ran: delete the branch to run them again';
            $this->report($saved, $token, $pull['sha'], 'success', ($count > 0 ? "{$count} migration file(s) ran on branch {$branch['name']}" : "Branch {$branch['name']} is up to date").$note);
        } catch (\Throwable $error) {
            // The commit counts as looked at, so the same failure does not come back every minute
            $keep(['sha' => $pull['sha'], 'error' => $error->getMessage()]);
            $this->report($saved, $token, $pull['sha'], 'failure', $error->getMessage());
        }
    }

    /** A person's yes to one commit. It must still be the newest one: a yes for what was read does not cover what came after. */
    private function approve(Project $project, mixed $number, mixed $sha): Reply
    {
        $saved = $this->settings($project) ?? throw new Fail(400, 'refused', 'No repository is connected to this project.');
        if (! is_int($number) || $number < 1 || ! is_string($sha) || $sha === '') {
            throw new Fail(400, 'refused', 'Name the pull request and the commit that was looked at.');
        }
        if (array_filter($this->state($project)['waiting'], fn ($one) => $one['number'] === $number && $one['reason'] === 'approval') === []) {
            throw new Fail(409, 'refused', 'This pull request is not waiting for a yes.');
        }
        $pull = $this->github($this->token($project, $saved), self::at($saved['repo'])."/pulls/{$number}");
        if (($pull['state'] ?? null) !== 'open') {
            throw new Fail(409, 'refused', 'This pull request is not open any more.');
        }
        if (! is_string($pull['head']['sha'] ?? null) || ! hash_equals($pull['head']['sha'], $sha)) {
            throw new Fail(409, 'refused', 'The pull request has a newer commit than the one shown. Look at it again, then say yes.');
        }
        $project->host->refresh($project);
        $now = $this->settings($project);
        if ($now === null || strcasecmp($now['repo'], $saved['repo']) !== 0) {
            throw new Fail(409, 'refused', 'Another repository was connected in the meantime.');
        }
        $this->save($project, ['approvals' => array_slice([$number => $sha] + $now['approvals'], 0, 200, true)] + $now);

        return Reply::json(['approved' => true]);
    }
}
