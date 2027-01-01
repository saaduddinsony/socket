<?php

namespace App\Dashboard;

use App\Socket\Projects;
use Socket\Core\Backup\Backups;
use Socket\Core\Backup\Carried;
use Socket\Core\Backup\Copy;
use Socket\Core\Branch\Plan;
use Socket\Core\Branch\Snapshot;
use Socket\Core\Db\DbError;
use Socket\Core\Dashboard\ProjectApi;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Schema\Applier;
use Socket\Core\Sql\SqlError;

/**
 * Branches of a project, and merging between a branch and its project.
 *
 * A branch is a project of its own: its own tables, sign-ins, keys and files. It starts with the
 * structure of the project it was made from and none of its data, unless the person asks for a
 * copy. Merging carries structure only, never rows.
 */
final class Branches
{
    public const NAME = '/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/D';

    private const MAKING = ['CREATING_PROJECT', 'RUNNING_MIGRATIONS'];

    /** Rows that say how a project is set up, and so come along without its data */
    private const SETUP = ['storage.buckets', 'pgmq.meta', 'supabase_migrations.schema_migrations'];

    public function __construct(private Projects $projects) {}

    public function answer(string $method, ?string $of, string $path, array $body): ?Reply
    {
        try {
            return $this->route($method, $of === '' ? null : $of, $path, $body);
        } catch (MergeRefused $refused) {
            return Reply::json(['message' => $refused->getMessage(), 'error' => ['message' => $refused->getMessage()], 'details' => $refused->about], $refused->status);
        }
    }

    private function route(string $method, ?string $of, string $path, array $body): ?Reply
    {
        if ($of === null) {
            if (! preg_match('#^/([\w-]+)(/diff)?$#D', $path, $m)) {
                return null;
            }
            $ref = $this->find($m[1]);
            if (isset($m[2])) {
                return $method === 'GET' ? new Reply(200, $this->plan($ref, 'merge', [])['plan']->sql, ['content-type' => 'text/plain; charset=utf-8']) : null;
            }
            if ($method === 'DELETE') {
                $this->delete($ref);

                return Reply::json(['success' => true]);
            }

            return $method === 'GET' ? Reply::json($this->show($ref)) : null;
        }
        $this->projects->has($of) || throw new Fail(404, 'not_found', 'Project not found');
        if ($path === '' && $method === 'GET') {
            return Reply::json($this->all($of));
        }
        if ($path === '' && $method === 'POST') {
            $name = $body['branch_name'] ?? $body['branchName'] ?? null;
            $git = $body['git_branch'] ?? $body['gitBranch'] ?? null;

            return Reply::json($this->show($this->create($of, is_string($name) ? trim($name) : '', is_string($git) ? $git : null, ($body['with_data'] ?? $body['withData'] ?? false) === true)), 201);
        }
        if ($path === '/merges' && $method === 'GET') {
            $this->takeBack($of);

            return Reply::json(array_map(fn ($one) => array_diff_key($one, ['sql' => 1]), $this->merges($of)));
        }
        if (preg_match('#^/([\w-]+)/merge$#D', $path, $m) && in_array($method, ['GET', 'POST'], true)) {
            $ref = $this->find($m[1]);
            if ($this->entry($ref)['branch']['of'] !== $of) {
                throw new Fail(404, 'not_found', 'Branch not found'); // it is only reached through its own project
            }
            $asked = $method === 'GET' ? $_GET : $body;
            $direction = ($asked['direction'] ?? '') === 'update' ? 'update' : 'merge';
            $choices = $asked['resolutions'] ?? [];
            $choices = is_string($choices) ? ($choices === '' ? [] : json_decode($choices, true) ?? throw new Fail(400, 'invalid_request', 'resolutions is not valid JSON')) : $choices;
            $choices = array_filter(is_array($choices) ? $choices : [], fn ($choice) => $choice === 'source' || $choice === 'target');
            if ($method === 'GET') {
                return Reply::json($this->preview($ref, $direction, $choices));
            }
            if (! is_string($body['hash'] ?? null) || $body['hash'] === '') {
                throw new Fail(400, 'invalid_request', 'Look at the changes first: the request names no plan.');
            }

            return Reply::json($this->merge($ref, $direction, $body['hash'], array_filter((array) ($body['confirmed'] ?? []), fn ($one) => is_string($one)), $choices));
        }

        return null;
    }

    // ------------------------------------------------------------------ the list

    private function entry(string $ref): array
    {
        return array_column($this->projects->all(), null, 'ref')[$ref];
    }

    /** @return string the ref of the project behind a branch, which goes by its ID or that ref */
    private function find(string $name): string
    {
        foreach ($this->projects->all() as $entry) {
            if (isset($entry['branch']) && ($entry['ref'] === $name || $entry['branch']['id'] === $name)) {
                return $entry['ref'];
            }
        }
        throw new Fail(404, 'not_found', 'Branch not found');
    }

    private function show(string $ref): array
    {
        $entry = $this->entry($ref);
        $branch = $entry['branch'];
        $url = rtrim($this->projects->find($ref)->url(), '/');

        return [
            'id' => $branch['id'], 'name' => $branch['name'], 'project_ref' => $ref, 'parent_project_ref' => $branch['of'], 'git_branch' => $branch['git_branch'], 'is_default' => false, 'status' => $branch['status'],
            'preview_project_status' => in_array($branch['status'], self::MAKING, true) ? 'COMING_UP' : 'ACTIVE_HEALTHY', 'persistent' => true, 'with_data' => $branch['with_data'], 'kind' => 'stack', 'status_detail' => $branch['detail'], 'merged_at' => $branch['merged_at'] ?? null,
            'pr_number' => $branch['pr']['number'] ?? null, 'pr_url' => $branch['pr']['state']['url'] ?? null, 'db_schema' => 'public', 'subdomain' => null, 'custom_domain' => null, 'ssl_status' => 'active', 'api_url' => $url, 'created_at' => $entry['created_at'], 'updated_at' => $branch['updated_at'],
        ];
    }

    private function all(string $of): array
    {
        $main = $this->entry($of);
        $list = [];
        foreach ($this->projects->branches($of) as $ref => $entry) {
            $this->isCutOff($entry['branch']) && $this->projects->noteBranch($ref, ['status' => 'MIGRATIONS_FAILED', 'detail' => 'This host stopped the work before it was done. Delete the branch and make it again, without the data if there is much of it.']);
            $list[] = $this->show($ref);
        }
        usort($list, fn ($a, $b) => strcmp($b['created_at'], $a['created_at']));

        return [[
            'id' => "main_{$of}", 'name' => 'main', 'project_ref' => $of, 'parent_project_ref' => $of, 'git_branch' => 'main', 'is_default' => true, 'status' => 'MIGRATIONS_PASSED', 'preview_project_status' => 'ACTIVE_HEALTHY', 'persistent' => true, 'with_data' => true, 'kind' => 'main',
            'status_detail' => null, 'merged_at' => null, 'pr_number' => null, 'pr_url' => null, 'db_schema' => 'public', 'subdomain' => null, 'custom_domain' => null, 'ssl_status' => 'active', 'api_url' => rtrim($this->projects->find($of)->url(), '/'), 'created_at' => $main['created_at'], 'updated_at' => $main['created_at'],
        ], ...$list];
    }

    private static function lockName(string $what, string $ref): string
    {
        return "branch:{$what}:{$ref}";
    }

    /** @return array<int,array{id:string,name:string,status:string,detail:?string,ref:string,number:int,state:?array}> the branches made for pull requests, by their numbers */
    public function ofPullRequests(string $of): array
    {
        $list = [];
        foreach ($this->all($of) as $one) {
            if ($one['pr_number'] !== null) {
                $list[$one['pr_number']] = ['id' => $one['id'], 'name' => $one['name'], 'status' => $one['status'], 'detail' => $one['status_detail'], 'ref' => $one['project_ref'], 'number' => $one['pr_number'], 'state' => $this->entry($one['project_ref'])['branch']['pr']['state'] ?? null];
            }
        }

        return $list;
    }

    private function isCutOff(array $branch): bool
    {
        if (! in_array($branch['status'], self::MAKING, true) || strtotime($branch['updated_at']) > time() - 90) {
            return false;
        }
        $db = $this->projects->find($branch['of'])->db;
        if (! $db->lock(self::lockName('make', $branch['id']))) {
            return false;
        }
        $db->unlock(self::lockName('make', $branch['id']));

        return true;
    }

    // ------------------------------------------------------------------ making one

    /**
     * @param  ?array{number:int,state:array}  $pull  the pull request it is for
     * @param  bool  $now  whether nobody waits for an answer, so that the rest follows at once
     */
    public function create(string $of, string $name, ?string $git, bool $data, ?array $pull = null, bool $now = false): string
    {
        if (! preg_match(self::NAME, $name) || strtolower($name) === 'main') {
            throw new Fail(400, 'invalid_name', 'A branch name has 1 to 40 letters, digits, "-" and "_", starts with a letter or digit, and is not "main".');
        }
        $parent = $this->entry($of);
        if (isset($parent['branch'])) {
            throw new Fail(400, 'is_branch', 'This is a branch. Make the new branch from its project.');
        }
        $lock = self::lockName('new', $of);
        $db = $this->projects->find($of)->db;
        if (! $db->lock($lock)) {
            throw new Fail(409, 'busy', 'Another branch of this project is being made. Try again in a moment.');
        }
        try {
            foreach ($this->projects->branches($of) as $other) {
                if (strcasecmp($other['branch']['name'], $name) === 0) {
                    throw new Fail(409, 'taken', "This project already has a branch called \"{$name}\".");
                }
            }
            $ref = $this->projects->create(mb_substr($parent['name'], 0, 50)." ({$name})", branch: [
                'of' => $of, 'id' => 'br_'.bin2hex(random_bytes(8)), 'name' => $name, 'git_branch' => mb_substr($git ?: $name, 0, 200), 'with_data' => $data, 'status' => 'CREATING_PROJECT', 'detail' => 'Making the tables of the branch', 'updated_at' => gmdate('Y-m-d\TH:i:s\Z'),
            ] + ($pull === null ? [] : ['pr' => $pull]));
        } finally {
            $db->unlock($lock);
        }
        $this->tell('project.branch_created', $of, $this->entry($ref)['branch']);
        $now ? $this->make($ref) : $this->projects->find($of)->host->later(fn () => $this->make($ref));

        return $ref;
    }

    /** Everything after the empty project is there. It goes on when the answer is on its way. */
    public function make(string $ref): void
    {
        $entry = $this->entry($ref);
        $parent = $this->projects->find($entry['branch']['of']);
        $branch = $this->projects->find($ref);
        $lock = self::lockName('make', $entry['branch']['id']);
        if (! $parent->db->lock($lock)) {
            return;
        }
        @set_time_limit(0);
        ignore_user_abort(true);
        $folder = $branch->path('making');
        $written = 0.0;
        $say = function (string $text, bool $now = true) use ($ref, &$written) {
            if ($now || microtime(true) - $written > 2) {
                $written = microtime(true);
                $this->projects->noteBranch($ref, ['status' => 'RUNNING_MIGRATIONS', 'detail' => $text]);
            }
        };
        try {
            $data = $entry['branch']['with_data'];
            $say('Copying tables, functions and policies');
            $tell = fn (string $step, array $about) => $say($step === 'files' ? "Copying files ({$about['done']} of {$about['total']})" : 'Copying tables, functions and policies'.($data ? " ({$about['done']} of {$about['total']})" : ''), false);
            // The structure may change while it is read. Then it is read again.
            for ($try = 0; $try < 5; $try++) {
                Backups::wipe($folder);
                @mkdir($folder, 0700, true);
                $before = Snapshot::of($parent);
                (new Copy($parent, $folder, $tell))->write(fn (string $key) => in_array($key, self::SETUP, true) || ($data && $this->isData($key)));
                $parent->useCatalog(null);
                if (Snapshot::of($parent) == $before) {
                    break;
                }
            }
            (new Copy($branch, $folder, $tell))->load();
            // A copy to try things in needs no backups every day. They can be turned on.
            $branch->host->saveSettings($branch, ['backups' => ['daily' => false]] + Carried::into($branch, $parent->settings));
            $this->keep($ref, Snapshot::of($branch), $before);
            $this->projects->noteBranch($ref, ['status' => 'MIGRATIONS_PASSED', 'detail' => null]);
        } catch (\Throwable $error) {
            $this->projects->noteBranch($ref, ['status' => 'MIGRATIONS_FAILED', 'detail' => mb_substr($error->getMessage(), 0, 2000)]);
            $parent->host->log('branches', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'ref' => $parent->ref()]);
        } finally {
            Backups::wipe($folder);
            $parent->db->unlock($lock);
        }
    }

    /** The rows of the app, its users and its files. Not what would run or reach somebody twice: jobs, sent requests and secrets stay behind. */
    private function isData(string $key): bool
    {
        [$schema] = explode('.', $key, 2);

        return in_array($key, ['auth.users', 'auth.identities', 'storage.objects', 'storage.object_versions', 'socket.sequences'], true) || $schema === 'pgmq' || ! \Socket\Core\Schema\Catalog::isReserved($schema);
    }

    /** Where both sides last agreed. A merge carries over what changed since. */
    private function keep(string $ref, array $branch, array $project): void
    {
        $path = $this->projects->find($ref)->path('branch.json.gz');
        $text = gzencode(json_encode(['format' => 1, 'branch' => $branch, 'project' => $project], JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        $temporary = $path.'.'.bin2hex(random_bytes(3));
        if (@file_put_contents($temporary, $text) !== strlen($text) || ! @rename($temporary, $path)) {
            @unlink($temporary);
            throw new Fail(507, 'no_space', 'There is no room left on this server');
        }
    }

    public function delete(string $ref): void
    {
        $branch = $this->entry($ref)['branch'];
        if (in_array($branch['status'], self::MAKING, true) && ! $this->isCutOff($branch)) {
            throw new Fail(409, 'busy', 'This branch is still being made. Delete it when that has finished.');
        }
        $this->projects->remove($ref);
        $this->tell('project.branch_deleted', $branch['of'], $branch);
    }

    private function tell(string $type, string $of, array $branch): void
    {
        Webhooks::tell($type, ['project' => Webhooks::about($this->entry($of)), 'branch' => ['id' => $branch['id'], 'name' => $branch['name']]], $of);
    }

    // ------------------------------------------------------------------ merging

    /** @return array{plan:Plan,source:Project,target:Project,sides:array,where:string} */
    private function plan(string $ref, string $direction, array $choices): array
    {
        $about = $this->entry($ref)['branch'];
        if ($about['status'] !== 'MIGRATIONS_PASSED') {
            throw new Fail(409, 'not_ready', 'This branch is not ready yet.');
        }
        $branch = $this->projects->find($ref);
        $project = $this->projects->find($about['of']);
        $base = json_decode((string) @gzdecode((string) @file_get_contents($branch->path('branch.json.gz'))), true);
        if (! is_array($base['branch'] ?? null) || ! is_array($base['project'] ?? null)) {
            throw new Fail(409, 'no_start', 'This branch has no starting point recorded.');
        }
        $now = ['branch' => Snapshot::of($branch), 'project' => Snapshot::of($project)];
        [$from, $to] = $direction === 'merge' ? ['branch', 'project'] : ['project', 'branch'];
        $where = $direction === 'merge' ? 'production' : 'the branch';

        return ['plan' => new Plan($now[$from], $now[$to], $base[$from], $base[$to], $choices, $where), 'source' => $from === 'branch' ? $branch : $project, 'target' => $to === 'branch' ? $branch : $project, 'from' => $from, 'to' => $to, 'now' => $now, 'base' => $base, 'where' => $where, 'about' => $about];
    }

    private function preview(string $ref, string $direction, array $choices): array
    {
        $made = $this->plan($ref, $direction, $choices);
        $plan = $made['plan'];
        $check = ['state' => 'skipped'];
        $db = $made['target']->db;
        $queues = array_filter($plan->steps, fn ($step) => $step['kind'] === 'queue' && $step['action'] === 'create');
        if ($db->mysql && $queues !== [] && array_filter($plan->steps, fn ($step) => $step['kind'] !== 'queue' && str_contains($step['key'], ':"pgmq".')) !== []) {
            $check['message'] = 'The permissions of a queue that does not exist yet cannot be tried out beforehand.';
        } elseif ($plan->sql !== '' && $plan->conflicts === []) {
            try {
                // Never wait long behind somebody else's lock while only checking
                $db->mysql || $db->run("select set_config('lock_timeout', '3s', false), set_config('statement_timeout', '30s', false)");
                $made['target']->engine()->script($plan->sql, true);
                $check = ['state' => 'passed'];
            } catch (SqlError|DbError|Fail $error) {
                $check = in_array($error instanceof Fail ? '' : $error->sqlstate, ['55P03', '57014'], true)
                    ? ['state' => 'skipped', 'message' => 'The changes could not be tried out in time, because the database is busy or a table is large.'] : ['state' => 'failed', 'message' => $error->getMessage()];
            } finally {
                $db->mysql || $db->run("select set_config('lock_timeout', '0', false), set_config('statement_timeout', '0', false)");
            }
        }

        return ['branch' => ['id' => $made['about']['id'], 'name' => $made['about']['name'], 'ref' => $ref, 'projectRef' => $made['about']['of']], 'direction' => $direction, 'plan' => $plan->show(), 'check' => $check, 'backups' => ['enabled' => true]];
    }

    /** @param list<string> $confirmed the IDs of the data-losing steps that the person said yes to */
    private function merge(string $ref, string $direction, string $hash, array $confirmed, array $choices): array
    {
        $of = $this->entry($ref)['branch']['of'];
        $db = $this->projects->find($of)->db;
        $lock = self::lockName('merge', $of);
        if (! $db->lock($lock)) {
            throw new Fail(409, 'busy', 'Another merge of this project is running. Try again when it is done.');
        }
        @set_time_limit(0);
        ignore_user_abort(true);
        try {
            $this->takeBack($of);
            $made = $this->plan($ref, $direction, $choices);
            [$plan, $where, $target] = [$made['plan'], $made['where'], $made['target']];
            if (! hash_equals($plan->hash, $hash)) {
                throw new MergeRefused(409, 'Something changed since these changes were shown. Look at them again before merging.', ['reason' => 'stale']);
            }
            if ($plan->conflicts !== []) {
                throw new MergeRefused(409, 'Both sides changed the same things. Choose a version for each.', ['reason' => 'conflicts', 'conflicts' => array_column($plan->conflicts, 'key')]);
            }
            $open = array_values(array_filter($plan->steps, fn ($step) => $step['destructive'] && ! in_array($step['id'], $confirmed, true)));
            if ($open !== []) {
                throw new MergeRefused(409, (count($open) === 1 ? 'One change deletes or converts' : count($open).' changes delete or convert')." data in {$where}. Confirm each of them to go on.", ['reason' => 'unconfirmed', 'steps' => array_column($open, 'id')]);
            }
            if ($plan->sql === '') {
                return ['merged' => false, 'steps' => 0, 'backup' => null, 'message' => 'There is nothing to merge.'];
            }
            // Before the first change. No backup, no merge.
            try {
                $backup = (new Backups($target))->makeNow();
            } catch (Fail $fail) {
                throw new MergeRefused($fail->status, "Nothing was changed, because {$where} could not be backed up first: {$fail->getMessage()}", ['reason' => 'backup']);
            }
            $record = ['id' => 0, 'branch_name' => $made['about']['name'], 'direction' => $direction, 'status' => 'running', 'steps' => array_map(fn ($step) => ['id' => $step['id'], 'title' => $step['title'], 'destructive' => $step['destructive']], $plan->steps), 'backup_name' => $backup, 'error' => null, 'started_at' => gmdate('Y-m-d\TH:i:s\Z'), 'finished_at' => null, 'sql' => $plan->sql];
            $record['id'] = $this->record($of, $record);
            // Either every change is made, or none
            try {
                $target->engine()->script($plan->sql);
            } catch (\Throwable $error) {
                $this->record($of, ['status' => 'failed', 'error' => mb_substr($error->getMessage(), 0, 4000), 'finished_at' => gmdate('Y-m-d\TH:i:s\Z')] + $record);
                throw new MergeRefused(500, "The merge stopped and {$where} was left exactly as it was. The database said: {$error->getMessage()}", ['reason' => 'failed', 'backup' => $backup]);
            }
            // From here on both sides agree on what the source held. What changed on the target alone is still to come back.
            $target->useCatalog(null);
            $now = Snapshot::of($target);
            $source = $made['now'][$made['from']];
            $agreed = $made['base'][$made['to']];
            foreach (array_keys($now + $agreed) as $key) {
                if (isset($plan->selected[$key]) || Plan::same($now[$key] ?? null, $source[$key] ?? null)) {
                    $agreed[$key] = $now[$key] ?? null;
                }
            }
            $agreed = array_filter($agreed);
            $made['to'] === 'project' ? $this->keep($ref, $source, $agreed) : $this->keep($ref, $agreed, $source);
            $direction === 'merge' && $this->projects->noteBranch($ref, ['merged_at' => gmdate('Y-m-d\TH:i:s\Z')]);
            $this->record($of, ['status' => 'done', 'finished_at' => gmdate('Y-m-d\TH:i:s\Z')] + $record);
            $count = count($plan->steps);

            return ['merged' => true, 'steps' => $count, 'backup' => $backup, 'message' => ($count === 1 ? '1 change was' : "{$count} changes were")." made in {$where}. The backup taken just before is {$backup}."];
        } finally {
            $db->unlock($lock);
        }
    }

    /** @return list<array> the merges of a project, newest first */
    private function merges(string $of): array
    {
        return json_decode((string) @file_get_contents($this->projects->find($of)->path('merges.json')), true) ?: [];
    }

    /** A merge that the host stopped in the middle is taken back whole. On MySQL that is work for whoever looks next. */
    private function takeBack(string $of): void
    {
        $last = $this->merges($of)[0] ?? null;
        $db = $this->projects->find($of)->db;
        if (($last['status'] ?? '') !== 'running' || ! $db->lock($lock = self::lockName('merge', $of))) {
            return;
        }
        try {
            $ref = array_key_first(array_filter($this->projects->branches($of), fn ($entry) => $entry['branch']['name'] === $last['branch_name']));
            $target = $this->projects->find($last['direction'] === 'merge' ? $of : ($ref ?? $of));
            $db->mysql && (new Applier($target))->sql('select 1', false, true);
            $target->useCatalog(null);
            $this->record($of, ['status' => 'failed', 'error' => 'This host stopped the merge before it was done. Whatever it had changed was taken back.', 'finished_at' => gmdate('Y-m-d\TH:i:s\Z')] + $last);
        } finally {
            $db->unlock($lock);
        }
    }

    /** @return int its number */
    private function record(string $of, array $merge): int
    {
        $all = array_column($this->merges($of), null, 'id');
        $merge['id'] = $merge['id'] ?: max([0, ...array_keys($all)]) + 1;
        $all[$merge['id']] = $merge;
        krsort($all);
        @file_put_contents($this->projects->find($of)->path('merges.json'), json_encode(array_slice(array_values($all), 0, 50)), LOCK_EX);

        return $merge['id'];
    }
}
