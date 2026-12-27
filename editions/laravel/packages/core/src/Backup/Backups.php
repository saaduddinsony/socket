<?php

namespace Socket\Core\Backup;

use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Schema\Postgres;
use Socket\Core\Schema\Setup;

/**
 * The backups of a project: made every day and on request, kept beside its files, and put back.
 *
 * On MySQL a restore builds the tables a second time and then points the project at them, so the
 * app never sees half of it. The old tables stay for a week. On Postgres the whole restore is one
 * transaction, and a backup made right before it is what brings the old data back.
 */
final class Backups
{
    private const UNDO_DAYS = 7;

    private const NAME = '/^socket-\d{8}T\d{6}Z-(scheduled|manual)$/';

    public function __construct(private Project $project) {}

    private function path(string $inside = ''): string
    {
        return $this->project->path('backups'.($inside === '' ? '' : "/{$inside}"));
    }

    private function read(string $name): ?array
    {
        $value = json_decode((string) @file_get_contents($this->path("{$name}.json")), true);

        return is_array($value) ? $value : null;
    }

    private function save(string $name, ?array $value): void
    {
        if ($value === null) {
            @unlink($this->path("{$name}.json"));

            return;
        }
        is_dir($this->path()) || @mkdir($this->path(), 0700, true);
        $temporary = $this->path($name.'.'.bin2hex(random_bytes(3)));
        if (@file_put_contents($temporary, json_encode($value)) === false || ! @rename($temporary, $this->path("{$name}.json"))) {
            @unlink($temporary);
            throw new Fail(507, 'no_space', 'There is no room left on this server');
        }
    }

    public static function wipe(string $folder): void
    {
        if (is_link($folder) || ! is_dir($folder)) {
            return;
        }
        foreach (array_diff(scandir($folder) ?: [], ['.', '..']) as $name) {
            is_dir("{$folder}/{$name}") && ! is_link("{$folder}/{$name}") ? self::wipe("{$folder}/{$name}") : @unlink("{$folder}/{$name}");
        }
        @rmdir($folder);
    }

    /** @return array<string,array> the finished ones, newest first */
    private function finished(): array
    {
        $found = [];
        foreach (is_dir($this->path()) ? scandir($this->path(), SCANDIR_SORT_DESCENDING) : [] as $name) {
            if (preg_match(self::NAME, $name) && ($about = Copy::manifest($this->path($name))) !== null) {
                $found[$name] = $about;
            }
        }

        return $found;
    }

    private function find(string $name): string
    {
        // The dashboard of the full edition names its files with an ending
        $name = preg_replace('/\.(dump|zip)$/', '', $name);
        if (! preg_match(self::NAME, $name) || Copy::manifest($this->path($name)) === null) {
            throw new Fail(404, 'not_found', 'There is no such backup');
        }

        return $name;
    }

    private function days(): int
    {
        return (int) $this->project->setting('backups.keep_days', 7);
    }

    public function status(): array
    {
        $job = $this->job();
        $undo = $this->read('restored');

        return [
            'enabled' => true, 'running' => ($job['state'] ?? '') === 'running', 'job' => $job === null ? null : array_diff_key($job, array_flip(['touched', 'tries', 'waiting', 'leftover'])), 'intervalHours' => $this->project->setting('backups.daily', true) ? 24 : 0, 'retentionDays' => $this->days(), 'undoDays' => self::UNDO_DAYS, 'lastError' => $this->read('failed'),
            'backups' => array_map(fn ($name, $about) => ['name' => "{$name}.zip", 'kind' => str_ends_with($name, 'scheduled') ? 'scheduled' : 'manual', 'createdAt' => $about['made_at'], 'sizeBytes' => $about['bytes'], 'local' => true, 'offsite' => false, 'offsiteError' => null, 'files' => $about['files'], 'postgres' => null, 'filesOutside' => false], array_keys($found = $this->finished()), $found),
            'restore' => $undo === null ? null : ['at' => $undo['at'], 'backup' => "{$undo['backup']}.zip", 'state' => $undo['state'], 'undoUntil' => $undo['until'], 'canUndo' => $undo['state'] === 'restored', 'otherServer' => ($undo['ours'] ?? true) ? null : ['keysDiffer' => false]],
            'newProject' => $this->newProject($job), 'offsite' => ['configured' => false, 'enabled' => false, 'endpoint' => null, 'bucket' => null, 'region' => null, 'prefix' => null, 'accessKeyId' => null, 'keyId' => null, 'retentionDays' => 0],
            'pitr' => ['enabled' => false, 'from' => null, 'archiveBytes' => 0, 'maxBytes' => 0, 'days' => 0, 'gapAt' => null, 'error' => null, 'checkedAt' => null], 'onJoinedServer' => false,
        ];
    }

    private function newProject(?array $job): ?array
    {
        $new = $this->read('new');
        // The message about it stays for a day
        if ($new === null || $job === null || $job['id'] !== $new['job'] || strtotime($job['finishedAt'] ?? 'now') < time() - 86_400) {
            return null;
        }

        return array_diff_key(['state' => ['done' => 'done', 'failed' => 'failed'][$job['state']] ?? $new['state']] + ($job['state'] === 'failed' ? ['error' => $job['error']] : []) + $new, ['job' => 1]);
    }

    // ------------------------------------------------------------------ the work, which goes on after the answer

    private function lockName(): string
    {
        return 'backups:'.$this->project->ref();
    }

    /** The work under way, or the last that ended. Work whose process the host stopped has failed. */
    private function job(): ?array
    {
        $job = $this->read('job');
        if ($job !== null && $job['state'] === 'running' && empty($job['waiting']) && $job['touched'] < time() - 90 && $this->project->db->lock($this->lockName())) {
            $this->project->db->unlock($this->lockName());
            $seconds = max(1, $job['touched'] - strtotime($job['startedAt']));
            $job = $this->failed($job, "This host stopped the work after about {$seconds} seconds. Let the host's cron run \"php artisan socket:cron\" every minute: work that cron starts may usually take longer.");
        }

        return $job;
    }

    private function failed(array $job, string $why): array
    {
        $job = ['state' => 'failed', 'error' => $why, 'finishedAt' => gmdate('Y-m-d\TH:i:s\Z'), 'steps' => array_map(fn ($step) => $step['state'] === 'running' ? ['state' => 'failed'] + $step : $step, $job['steps'])] + $job;
        $this->save('job', $job);
        $job['type'] === 'backup' && $this->save('failed', ['message' => $why, 'at' => $job['finishedAt']]);
        $this->clean($job);

        return $job;
    }

    /** What an unfinished piece of work left behind */
    private function clean(array $job): void
    {
        if ($job['type'] === 'backup' && $job['backup'] !== null && Copy::manifest($this->path($job['backup'])) === null) {
            self::wipe($this->path($job['backup']));
        }
        if (isset($job['leftover']) && $job['leftover'] !== $this->project->config['prefix'] && $this->project->db->mysql) {
            $target = $this->as($job['leftover']);
            if ($target->store()->exists()) {
                // First it takes back the step that was cut off, so that the list of tables is right
                (new \Socket\Core\Schema\Applier($target))->sql('select 1', false, true);
                Setup::remove($target);
            }
        }
    }

    /** @param list<array{0:string,1:string}> $steps */
    private function start(string $type, ?string $backup, array $steps): void
    {
        if (($this->job()['state'] ?? '') === 'running') {
            throw new Fail(409, 'busy', 'A backup or a restore is still running');
        }
        $this->save('job', ['id' => bin2hex(random_bytes(6)), 'type' => $type, 'state' => 'running', 'backup' => $backup, 'startedAt' => gmdate('Y-m-d\TH:i:s\Z'), 'finishedAt' => null, 'error' => null, 'waiting' => true, 'touched' => time(), 'tries' => 0,
            'steps' => array_map(fn ($step) => ['key' => $step[0], 'label' => $step[1], 'state' => 'waiting'], $steps)]);
        $this->project->host?->later(fn () => (new self($this->project))->work());
    }

    public function make(string $kind): void
    {
        $this->start('backup', 'socket-'.gmdate('Ymd\THis\Z')."-{$kind}", [['database', 'Copy the database'], ['files', 'Add the uploaded files']]);
    }

    /** Makes one while the caller waits. @return string its name */
    public function makeNow(): string
    {
        $this->make('manual');
        $id = $this->read('job')['id'];
        $this->work();
        $job = $this->read('job');
        if ($job['id'] !== $id || $job['state'] !== 'done') {
            throw new Fail(500, 'backup', $job['error'] ?? 'Another backup was running');
        }

        return "{$job['backup']}.zip";
    }

    public function restore(string $name): void
    {
        $name = $this->find($name);
        $this->start('restore', $name, [['before', $this->project->db->mysql ? 'Get ready' : 'Back up what is there now'], ['database', 'Put the database back'], ['files', 'Put the files back'], ['switch', 'Switch the project over']]);
    }

    public function restoreNew(string $name, string $title): void
    {
        $name = $this->find($name);
        $title = mb_substr(trim($title), 0, 100);
        if ($title === '') {
            throw new Fail(400, 'invalid_name', 'The new project needs a name');
        }
        $this->start('restore', $name, [['before', 'Make the new project'], ['database', 'Put the database in'], ['files', 'Put the files in']]);
        $this->save('new', ['ref' => '', 'name' => $title, 'state' => 'creating', 'job' => $this->read('job')['id']]);
    }

    public function undo(): void
    {
        $undo = $this->read('restored');
        if (($undo['state'] ?? '') !== 'restored') {
            throw new Fail(400, 'nothing', 'There is no restore to undo');
        }
        $this->start('undo', $undo['backup'], [['database', 'Bring back the data from before the restore']]);
    }

    /** Lets go of the data from before the last restore */
    public function drop(): bool
    {
        $undo = $this->read('restored');
        if (($undo['state'] ?? '') !== 'restored') {
            return false;
        }
        if (($this->job()['state'] ?? '') === 'running') {
            throw new Fail(409, 'busy', 'A backup or a restore is still running');
        }
        $this->forgetOld($undo);
        $this->save('restored', ['state' => 'kept'] + $undo);

        return true;
    }

    private function forgetOld(array $undo): void
    {
        if (isset($undo['prefix']) && $undo['prefix'] !== $this->project->config['prefix']) {
            Setup::remove($this->as($undo['prefix']));
        }
        self::wipe($this->path('before'));
    }

    public function delete(string $name): void
    {
        $name = $this->find($name);
        $job = $this->job();
        if (($job['state'] ?? '') === 'running' && $job['backup'] === $name) {
            throw new Fail(409, 'busy', 'This backup is in use');
        }
        self::wipe($this->path($name));
    }

    public function download(string $name): Reply
    {
        $name = $this->find($name);
        $folder = $this->path($name);
        $files = [];
        foreach (new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($folder, \FilesystemIterator::SKIP_DOTS)) as $file) {
            $files[$name.'/'.substr($file->getPathname(), strlen($folder) + 1)] = $file->getPathname();
        }
        ksort($files);

        return new Reply(200, function () use ($files) {
            @set_time_limit(0);
            while (ob_get_level() > 0) {
                ob_end_flush();
            }
            Zip::send($files);
        }, ['content-type' => 'application/zip', 'content-length' => (string) Zip::size($files), 'content-disposition' => "attachment; filename=\"{$name}.zip\"", 'cache-control' => 'no-store', 'x-accel-buffering' => 'no']);
    }

    /** The same project with other tables behind it */
    private function as(string $prefix): Project
    {
        return new Project($this->project->db, ['prefix' => $prefix] + $this->project->config, $this->project->settings, $this->project->host);
    }

    /** Called by the cron and by a worker: what waits, and what is due each day */
    public function tick(): void
    {
        $job = $this->job();
        if (($job['state'] ?? '') === 'running') {
            $this->work();

            return;
        }
        $undo = $this->read('restored');
        if (($undo['state'] ?? '') === 'restored' && strtotime($undo['until']) < time()) {
            $this->drop();
        }
        if (! $this->project->setting('backups.daily', true)) {
            return;
        }
        $names = array_keys(array_filter($this->finished(), fn ($name) => str_ends_with($name, 'scheduled'), ARRAY_FILTER_USE_KEY));
        $last = isset($names[0]) ? strtotime(substr($names[0], 7, 16)) : 0;
        $failed = $this->read('failed');
        if ($last > time() - 86_400 + 300 || ($failed !== null && strtotime($failed['at']) > time() - 6 * 3600) || $this->isEmpty()) {
            return;
        }
        $this->make('scheduled');
        $this->work();
        // Old ones go only once a new one is there
        if (($this->read('job')['state'] ?? '') === 'done') {
            foreach (array_slice($names, 0) as $name) {
                if (strtotime(substr($name, 7, 16)) < time() - $this->days() * 86_400) {
                    self::wipe($this->path($name));
                }
            }
        }
    }

    /** A project that nobody has used yet needs no daily backup */
    private function isEmpty(): bool
    {
        $catalog = $this->project->catalog();
        $own = $catalog->ownSchemas();

        return array_filter($catalog->tables, fn ($table) => in_array($table['schema'], $own, true)) === [] && ! $this->project->db->value($this->project->sql('select count(*) from {storage.objects}')) && ! $this->project->db->value($this->project->sql('select count(*) from {auth.users}'));
    }

    public function work(): void
    {
        $db = $this->project->db;
        if (! $db->lock($this->lockName())) {
            return;
        }
        try {
            $job = $this->read('job');
            if ($job === null || $job['state'] !== 'running' || empty($job['waiting'])) {
                return;
            }
            @set_time_limit(0);
            ignore_user_abort(true);
            $job = ['waiting' => false, 'touched' => time()] + $job;
            $this->save('job', $job);
            $written = 0.0;
            $tell = function (string $key, array $about) use (&$job, &$written) {
                foreach ($job['steps'] as $index => $step) {
                    if ($step['key'] === $key) {
                        $new = $step['state'] === 'waiting';
                        for ($before = 0; $before < $index; $before++) {
                            $job['steps'][$before]['state'] = 'done';
                        }
                        $job['steps'][$index] = $about + ['state' => 'running'] + $step;
                        $job['steps'][$index]['state'] = 'running';
                        if ($new || microtime(true) - $written > 0.7) {
                            $written = microtime(true);
                            $job['touched'] = time();
                            $this->save('job', $job);
                        }
                    }
                }
            };
            try {
                match ($job['type']) {
                    'backup' => $this->doBackup($job['backup'], $tell),
                    'restore' => $this->doRestore($job, $tell),
                    'undo' => $this->doUndo($tell),
                };
                $job['steps'] = array_map(fn ($step) => ['state' => 'done'] + $step, $job['steps']);
                $this->save('job', array_diff_key(['state' => 'done', 'finishedAt' => gmdate('Y-m-d\TH:i:s\Z')] + $job, ['leftover' => 1]));
                $job['type'] === 'backup' && $this->save('failed', null);
            } catch (\Throwable $error) {
                $this->project->useCatalog(null);
                $this->failed($job, $error instanceof Fail ? $error->getMessage() : 'It did not work: '.$error->getMessage());
                $this->project->host?->log('backups', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'ref' => $this->project->ref()]);
            }
        } finally {
            $db->unlock($this->lockName());
        }
    }

    private function doBackup(string $name, \Closure $tell): void
    {
        self::wipe($this->path($name));
        if (! @mkdir($this->path($name), 0700, true)) {
            throw new Fail(500, 'internal', 'The folder for backups cannot be written. Check its permissions.');
        }
        (new Copy($this->project, $this->path($name), $tell))->write();
    }

    private function doRestore(array &$job, \Closure $tell): void
    {
        $db = $this->project->db;
        $folder = $this->path($job['backup']);
        $about = Copy::manifest($folder) ?? throw new Fail(400, 'bad_backup', 'This backup is not complete');
        $tell('before', []);
        $new = $this->read('new');
        if (($new['job'] ?? '') === $job['id']) {
            $target = $this->project->host->newProject($new['name']);
            $this->save('new', ['ref' => $target->ref(), 'state' => 'restoring'] + $new);
            $this->project->host->saveSettings($target, Carried::into($target, json_decode((string) @file_get_contents("{$folder}/settings.json"), true)));
            (new Copy($target, $folder, $tell))->load();

            return;
        }
        $old = $this->read('restored');
        if (($old['state'] ?? '') === 'restored') {
            // Only the data from before the latest restore is kept
            $this->forgetOld($old);
        }
        $undo = ['at' => gmdate('Y-m-d\TH:i:s\Z'), 'backup' => $job['backup'], 'state' => 'restored', 'until' => gmdate('Y-m-d\TH:i:s\Z', time() + self::UNDO_DAYS * 86_400), 'ours' => Copy::isOurs($this->project, $about)];
        if ($db->mysql) {
            $target = $this->as($this->freePrefix());
            $job['leftover'] = $target->config['prefix'];
            $this->save('job', $job);
            Setup::bring($target);
            (new Copy($target, $folder, $tell))->load();
            $tell('switch', []);
            foreach (['socket.audit', 'socket.logs', 'socket.traffic'] as $kept) {
                $db->run("insert into {$target->table($kept)} select * from {$this->project->table($kept)}");
            }
            $this->project->host->usePrefix($this->project, $target->config['prefix']);
            unset($job['leftover']);
            $this->save('restored', $undo + ['prefix' => $this->project->config['prefix']]);

            return;
        }
        self::wipe($this->path('before'));
        @mkdir($this->path('before'), 0700, true);
        (new Copy($this->project, $this->path('before')))->write();
        $this->replace($folder, $tell);
        $this->save('restored', $undo);
    }

    /** All of it in one transaction: the old data goes only when the new is there */
    private function replace(string $folder, \Closure $tell): void
    {
        $db = $this->project->db;
        $db->transaction(function () use ($db, $folder, $tell) {
            $kept = ['socket.audit', 'socket.logs', 'socket.traffic'];
            foreach ($kept as $index => $table) {
                $db->run("create temporary table socket_kept_{$index} on commit drop as select * from {$table}");
            }
            (new Postgres($db))->remove($this->project);
            $this->project->useCatalog(null);
            Setup::bring($this->project);
            (new Copy($this->project, $folder, $tell))->load();
            foreach ($kept as $index => $table) {
                $id = $table === 'socket.traffic' ? '' : ' overriding system value';
                $db->run("insert into {$table}{$id} select * from pg_temp.socket_kept_{$index}");
                $id !== '' && $db->run("select setval(pg_get_serial_sequence('{$table}', 'id'), greatest((select max(id) from {$table}), 1))");
            }
            $tell('switch', []);
        }, 1);
        $this->project->useCatalog(null);
    }

    private function doUndo(\Closure $tell): void
    {
        $tell('database', []);
        $undo = $this->read('restored');
        if ($this->project->db->mysql) {
            $restored = $this->project->config['prefix'];
            $this->project->host->usePrefix($this->project, $undo['prefix']);
            $this->save('restored', ['state' => 'undone'] + $undo);
            Setup::remove($this->as($restored));

            return;
        }
        $this->replace($this->path('before'), $tell);
        $this->save('restored', ['state' => 'undone'] + $undo);
        self::wipe($this->path('before'));
    }

    private function freePrefix(): string
    {
        do {
            $prefix = 's'.substr(str_shuffle('abcdefghijkmnpqrstuvwxyz'), 0, 3).'_';
        } while ($this->project->db->value('select count(*) from information_schema.tables where table_schema = database() and table_name like ?', [addcslashes($prefix, '_').'%']) > 0);

        return $prefix;
    }

    // ------------------------------------------------------------------ what the page asks

    public function answer(string $method, string $path, array $body, bool $admin, Request $request): ?Reply
    {
        if (! $admin && ! ($method === 'GET' && $path === '')) {
            throw new Fail(403, 'forbidden', 'Only owners and administrators use the backups: they hold everything of the project');
        }
        $started = fn () => Reply::json(['started' => true], 202);
        $sure = function () use ($body) {
            if (($body['confirm'] ?? '') !== $this->project->ref()) {
                throw new Fail(400, 'not_confirmed', 'Confirm with the ID of the project');
            }
        };
        switch ("{$method} {$path}") {
            case 'GET ':
                $status = $this->status();

                return Reply::json(['region' => 'local', 'walg_enabled' => false, 'pitr_enabled' => false, 'physical_backup_data' => new \stdClass,
                    'backups' => array_map(fn ($index, $backup) => ['id' => $index + 1, 'inserted_at' => $backup['createdAt'], 'isPhysicalBackup' => false, 'project_id' => 1, 'status' => 'COMPLETED'], array_keys($status['backups']), $status['backups']), 'socket' => $status]);
            case 'POST ':
                $this->make('manual');

                return $started();
            case 'POST /restore':
                if (isset($body['moment'])) {
                    throw new Fail(400, 'not_here', 'Going back to any minute needs a Postgres server of its own');
                }
                if (($body['target'] ?? 'in-place') === 'new-project') {
                    $this->restoreNew((string) ($body['name'] ?? ''), (string) ($body['projectName'] ?? ''));

                    return $started();
                }
                $sure();
                $this->restore((string) ($body['name'] ?? ''));

                return $started();
            case 'PUT /restore':
                $this->undo();

                return $started();
            case 'DELETE /restore':
                $sure();

                return Reply::json(['removed' => $this->drop()]);
            case 'GET /restore':
                return Reply::json(['keys' => null]);
        }
        if (preg_match('#^/([\w.-]+)$#', $path, $m) && in_array($method, ['GET', 'DELETE'], true)) {
            if ($method === 'GET') {
                return $this->download($m[1]);
            }
            $this->delete($m[1]);

            return Reply::json(['removed' => true]);
        }

        return null;
    }
}
