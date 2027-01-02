<?php

namespace Socket\Core\Storage;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Bucket;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;

/**
 * Uploaded files in a bucket outside this host. Each row says where its file is, and both places are looked at, so
 * files can move while the app goes on.
 *
 * An upload always lands on this host first, and goes to the bucket after its answer: a visitor does not wait for a
 * second transfer, and an upload does not fail because the bucket cannot be reached.
 */
final class Away
{
    /** Rows looked at in one go */
    private const PAGE = 1000;

    private const FIRST = '00000000-0000-0000-0000-000000000000';

    private static bool $planned = false;

    private ?Bucket $bucket = null;

    public function __construct(private Project $project) {}

    private function config(): array
    {
        $config = $this->project->settings['storage']['away'] ?? [];

        return is_array($config) ? $config : [];
    }

    private function keep(?array $config): void
    {
        $this->project->host->refresh($this->project);
        $settings = $this->project->settings;
        $settings['storage'] = ['away' => $config] + ($settings['storage'] ?? []);
        if ($config === null) {
            unset($settings['storage']['away']);
        }
        $this->project->host->saveSettings($this->project, $settings);
        $this->bucket = null;
    }

    /** Whether files may be in a bucket, also while they are on their way to it or back */
    public function isKnown(): bool
    {
        return $this->config() !== [];
    }

    /** Whether new files go there */
    public function isOn(): bool
    {
        return ($this->config()['on'] ?? false) === true;
    }

    public function bucket(?array $config = null): Bucket
    {
        if ($config === null && $this->bucket !== null) {
            return $this->bucket;
        }
        $of = $config ?? $this->config();
        $secret = Seal::open($this->project, 'file-storage', $of['secret'] ?? '') ?? throw new Fail(500, 'sealed', 'The secret key of the S3 bucket cannot be read any more. Enter it again under Storage, Settings.');
        $bucket = new Bucket($of['endpoint'], $of['region'], $of['bucket'], $of['id'], $secret, $of['path'], $of['folder'].'/', $this->project->url());

        return $config === null ? $this->bucket = $bucket : $bucket;
    }

    // ------------------------------------------------------------------ what the page asks

    private function place(): ?array
    {
        $config = $this->config();

        return $config === [] ? null : ['endpoint' => $config['endpoint'], 'region' => $config['region'], 'bucket' => $config['bucket'], 'pathStyle' => $config['path'], 'accessKey' => $config['id']];
    }

    public function status(): array
    {
        if (! function_exists('curl_init')) {
            return ['available' => false, 'reason' => 'This needs the PHP extension curl. Your hosting control panel can switch it on.'];
        }
        $job = $this->job();
        if (($job['state'] ?? '') === 'running' && $job['touched'] < time() - 30) {
            // The host ended it, or it waits for its next turn
            $this->later();
        }

        // The bucket's details go a moment after the files are all here
        $back = ($job['state'] ?? '') === 'done' && ($job['to'] ?? '') === 'here';

        return ['available' => true, 's3' => $this->isOn() ? $this->place() : null, 'next' => $this->isOn() || $back ? null : $this->place(), 'job' => $job === null ? ['state' => 'idle'] : array_diff_key($job, ['touched' => 1, 'cursor' => 1])];
    }

    public function answer(array $body): array
    {
        $action = $body['action'] ?? '';
        if ($action === 'stop') {
            $job = $this->job();
            if (($job['state'] ?? '') === 'running' && $job['kind'] === 'move' && $job['step'] === 'copy') {
                $this->save(['state' => 'failed', 'error' => 'It was stopped.', 'endedAt' => self::now()] + $job);
            }

            return $this->status();
        }
        if (($this->job()['state'] ?? '') === 'running') {
            throw new Fail(409, 'busy', 'Files are being moved or checked already');
        }
        match ($action) {
            'check' => $this->check($body),
            'move-to-s3' => $this->isOn() ? throw new Fail(409, 'there', 'The files are in an S3 bucket already') : ($this->isKnown() ? $this->start('away') : throw new Fail(409, 'unchecked', 'Check the connection to an S3 bucket first')),
            'move-here' => $this->isOn() ? $this->start('here') : throw new Fail(409, 'here', 'The files are on this server already'),
            'forget' => $this->forget(),
            'change-key' => $this->changeKey($body),
            'remove-local-copy' => $this->isOn() ? $this->start('clear') : throw new Fail(409, 'here', 'The files are only on this server, so there is no copy to remove'),
            default => throw new Fail(400, 'invalid', 'Unknown action'),
        };

        return $this->status();
    }

    private function check(array $body): void
    {
        if ($this->isOn()) {
            throw new Fail(409, 'there', 'The files are in an S3 bucket already. Move them back to this server before you choose another one.');
        }
        if ($this->count('s3')[0] > 0 && $this->isKnown()) {
            throw new Fail(409, 'there', 'Some files are still in the other bucket. Finish moving them first.');
        }
        $found = Bucket::check($body, $this->project->url());
        $secret = is_string($body['secretKey'] ?? null) ? trim($body['secretKey']) : '';
        if ($secret === '') {
            throw new Fail(400, 'missing', 'The secret key is missing');
        }
        // The files of a project from another server lie under the ID that the project had there
        $config = ['on' => false, 'path' => ($body['pathStyle'] ?? true) === true, 'folder' => $this->project->setting('storage.folder', $this->project->ref()), 'secret' => Seal::close($this->project, 'file-storage', $secret)] + $found;
        $bucket = $this->bucket($config);
        $bucket->try();
        $owner = $bucket->get('socket-owner');
        $me = $this->id();
        if ($owner !== null && $owner !== $me && ($body['takeOver'] ?? false) !== true) {
            throw new Fail(409, 'taken', 'Another server keeps the files of a project with this ID in this bucket. Choose another bucket, or take them over if that server is lost.');
        }
        $bucket->put('socket-owner', $me);
        $files = $bytes = 0;
        foreach ($bucket->list('files/') as [$size]) {
            $files++;
        }
        [$mine, $bytes] = $this->count('disk');
        $this->keep($config);
        $this->save(['state' => 'done', 'kind' => 'check', 'result' => ['files' => $mine, 'bytes' => $bytes, 'found' => $files], 'startedAt' => self::now(), 'endedAt' => self::now()]);
    }

    /** Tells this project on this installation from one that was made from its backup */
    private function id(): string
    {
        return hash_hmac('sha256', 'socket storage owner '.$this->project->ref(), $this->project->config['seal_key'] ?? $this->project->config['jwt_secret']);
    }

    private function changeKey(array $body): void
    {
        $config = $this->config();
        if (! $this->isOn()) {
            throw new Fail(409, 'here', 'The files are on this server');
        }
        $found = Bucket::check(['accessKey' => $body['accessKey'] ?? null] + $config, $this->project->url());
        $secret = is_string($body['secretKey'] ?? null) ? trim($body['secretKey']) : '';
        if ($secret === '') {
            throw new Fail(400, 'missing', 'The secret key is missing');
        }
        $config = ['id' => $found['id'], 'secret' => Seal::close($this->project, 'file-storage', $secret)] + $config;
        $bucket = $this->bucket($config);
        $bucket->try();
        if ($bucket->get('socket-owner') !== $this->id()) {
            throw new Fail(409, 'other', 'This key opens another bucket than the one with the files');
        }
        $this->keep($config);
    }

    private function forget(): void
    {
        if ($this->isOn() || $this->count('s3')[0] > 0) {
            throw new Fail(409, 'there', 'Files are still in this bucket');
        }
        $this->keep(null);
        $this->save(null);
    }

    // ------------------------------------------------------------------ rows

    /** @return array{0:int,1:int} files and bytes in a place */
    private function count(string $place): array
    {
        $size = $this->project->db->mysql ? "cast(json_unquote(json_extract(metadata, '$.size')) as signed)" : "(metadata->>'size')::bigint";
        $files = $bytes = 0;
        foreach (['storage.objects' => '', 'storage.object_versions' => ' and not is_delete_marker'] as $table => $more) {
            $row = $this->project->db->one($this->project->sql("select count(*) as files, coalesce(sum({$size}), 0) as bytes from {{$table}} where place = ?{$more}"), [$place]);
            $files += (int) $row['files'];
            $bytes += (int) $row['bytes'];
        }

        return [$files, $bytes];
    }

    /** @return list<string> versions in a place, in order */
    private function next(string $place, string $after, int $limit = self::PAGE): array
    {
        return $this->project->db->column($this->project->sql("select version from {storage.objects} where place = ? and version > ? union select version from {storage.object_versions} where place = ? and not is_delete_marker and version > ? order by version limit {$limit}"), [$place, $after, $place, $after]);
    }

    /** Writes down that files are somewhere else now. @param list<string> $versions @return list<string> those that a row still needs */
    private function flip(array $versions, string $to): array
    {
        if ($versions === []) {
            return [];
        }
        $marks = implode(', ', array_fill(0, count($versions), '?'));
        foreach (['storage.objects', 'storage.object_versions'] as $table) {
            $this->project->db->run($this->project->sql("update {{$table}} set place = ? where version in ({$marks})"), [$to, ...$versions]);
        }

        return $this->needed($versions);
    }

    private function needed(array $versions): array
    {
        $marks = implode(', ', array_fill(0, count($versions), '?'));

        return $versions === [] ? [] : $this->project->db->column($this->project->sql("select version from {storage.objects} where version in ({$marks}) union select version from {storage.object_versions} where version in ({$marks})"), [...$versions, ...$versions]);
    }

    /** What the bucket holds between two versions. @return array<string,int> with sizes */
    private function there(string $after, string $last): array
    {
        $found = [];
        foreach ($this->bucket()->list('files/', "files/{$after}") as $key => [$size]) {
            $version = substr($key, 6);
            if (strcmp($version, $last) > 0) {
                break;
            }
            $found[$version] = $size;
        }

        return $found;
    }

    private function disk(string $version): string
    {
        return (new Disk($this->project))->path($version);
    }

    public function send(string $version): void
    {
        $path = $this->disk($version);
        $file = @fopen($path, 'rb') ?: throw Objects::missing();
        try {
            $this->bucket()->send("files/{$version}", fn () => (string) fread($file, 1_048_576), (int) fstat($file)['size']);
        } finally {
            fclose($file);
        }
    }

    /** Brings a file into a new temporary one. @return ?string its path, or null when the bucket does not hold it */
    public function fetch(string $version): ?string
    {
        $path = (new Disk($this->project))->temporary();
        $file = fopen($path, 'wb');
        try {
            $there = $this->bucket()->read("files/{$version}", function (string $piece) use ($file) {
                if (fwrite($file, $piece) !== strlen($piece)) {
                    throw new Fail(507, 'no_space', 'There is no room left on this server');
                }
            });
        } catch (\Throwable $error) {
            fclose($file);
            @unlink($path);
            throw $error;
        }
        if (! fclose($file) || ! $there) {
            @unlink($path);

            return $there ? throw new Fail(507, 'no_space', 'There is no room left on this server') : null;
        }

        return $path;
    }

    // ------------------------------------------------------------------ a move, which goes on after the answer

    private static function now(): string
    {
        return gmdate('Y-m-d\TH:i:s\Z');
    }

    private function file(): string
    {
        return $this->project->path('storage-job.json');
    }

    private function job(): ?array
    {
        $job = json_decode((string) @file_get_contents($this->file()), true);

        return is_array($job) ? $job : null;
    }

    private function save(?array $job): void
    {
        if ($job === null) {
            @unlink($this->file());

            return;
        }
        $temporary = $this->file().bin2hex(random_bytes(3));
        file_put_contents($temporary, json_encode(['touched' => time()] + $job)) !== false && rename($temporary, $this->file());
    }

    private function start(string $what): void
    {
        [$files, $bytes] = $this->count($what === 'away' ? 'disk' : 's3');
        if ($what === 'here' && ($free = @disk_free_space($this->project->path())) !== false && $free < $bytes * 1.05) {
            throw new Fail(507, 'no_space', 'This server has not enough free space for all files');
        }
        $this->save(['state' => 'running', 'kind' => $what === 'clear' ? 'clear' : 'move', 'to' => $what, 'step' => $what === 'clear' ? 'clear' : 'copy', 'progress' => ['files' => 0, 'ofFiles' => $files, 'bytes' => 0, 'ofBytes' => $bytes], 'result' => ['files' => 0, 'bytes' => 0, 'missingBefore' => 0, 'removed' => 0, 'kept' => 0], 'cursor' => self::FIRST, 'startedAt' => self::now()]);
        $this->later();
    }

    /** Goes on once the answer is on its way */
    public function later(): void
    {
        if (! self::$planned) {
            self::$planned = true;
            $this->project->host?->later(function () {
                self::$planned = false;
                (new self($this->project))->work(25);
            });
        }
    }

    public function tick(): void
    {
        $this->work(240);
    }

    /** Goes on with a move, and then sends out what came in between, for about so many seconds */
    public function work(int $seconds): void
    {
        if (! $this->isKnown()) {
            return;
        }
        $db = $this->project->db;
        $name = 'files:'.$this->project->ref();
        // Whoever is at it already looks once more afterwards, so that a file that came in just now is not forgotten
        $again = $this->project->path('storage-again');
        @touch($again);
        if (! $db->lock($name)) {
            return;
        }
        @unlink($again);
        $until = microtime(true) + $seconds;
        try {
            $this->project->host?->refresh($this->project);
            @set_time_limit(0);
            ignore_user_abort(true);
            while (($job = $this->job()) !== null && $job['state'] === 'running') {
                if (microtime(true) > $until) {
                    $this->save(['touched' => 0] + $job);

                    return;
                }
                try {
                    $this->step($job, $until);
                } catch (\Throwable $error) {
                    $this->save(['state' => 'failed', 'error' => $error instanceof Fail ? $error->getMessage() : 'It did not work: '.$error->getMessage(), 'endedAt' => self::now()] + ($this->job() ?? $job));
                    $this->project->host?->log('storage', 'error', 'Moving files: '.$error->getMessage());

                    return;
                }
            }
            $this->settle($until);
        } finally {
            $db->unlock($name);
        }
        clearstatcache(true, $again);
        if (is_file($again) && $until - microtime(true) > 1) {
            $this->work((int) ($until - microtime(true)));
        }
    }

    /** One page of rows, or the change to the next step */
    private function step(array $job, float $until): void
    {
        $here = $job['to'] === 'here';
        if ($job['step'] === 'clear') {
            $this->clear($job);

            return;
        }
        $versions = $this->next($here ? 's3' : 'disk', $job['cursor']);
        if ($versions === []) {
            $this->turn($job);

            return;
        }
        $finish = $job['step'] === 'finish';
        // What is there already needs no second transfer
        $there = $here ? [] : $this->there($job['cursor'], end($versions));
        $good = [];
        foreach ($versions as $version) {
            $size = $here ? $this->bring($version) : $this->bringAway($version, $there[$version] ?? null);
            if ($size === null) {
                $finish && $job['result']['missingBefore']++;
            } else {
                $good[] = $version;
                $job['progress']['files']++;
                $job['progress']['bytes'] += $size;
                if ($finish) {
                    $job['result']['files']++;
                    $job['result']['bytes'] += $size;
                }
            }
            $job['cursor'] = $version;
            if (microtime(true) - ($saved ??= microtime(true)) > 0.7 || microtime(true) > $until) {
                if (($this->job()['state'] ?? '') !== 'running') {
                    return; // Somebody pressed Stop
                }
                $this->save($job);
                $saved = microtime(true);
                if (microtime(true) > $until) {
                    break;
                }
            }
        }
        $finish && $this->flip($good, $here ? 'disk' : 's3');
        ($this->job()['state'] ?? '') === 'running' && $this->save($job);
    }

    private function bringAway(string $version, ?int $there): ?int
    {
        $path = $this->disk($version);
        clearstatcache(true, $path);
        if (! is_file($path)) {
            // It may have been sent already, or be there since before a restore
            return $there;
        }
        $size = (int) filesize($path);
        $there === $size || $this->send($version);

        return $size;
    }

    private function bring(string $version): ?int
    {
        $path = $this->disk($version);
        clearstatcache(true, $path);
        if (is_file($path)) {
            return (int) filesize($path);
        }
        $temporary = $this->fetch($version);
        if ($temporary === null) {
            return null;
        }
        $size = (int) filesize($temporary);
        (new Disk($this->project))->keep($temporary, $version);

        return $size;
    }

    /** All files are in both places. New ones go to the other from here on, and the rows are told. */
    private function turn(array $job): void
    {
        if ($job['step'] === 'copy') {
            $this->keep(['on' => $job['to'] === 'away'] + $this->config());
            $this->save(['step' => 'finish', 'cursor' => self::FIRST, 'progress' => ['files' => 0, 'bytes' => 0] + $job['progress']] + $job);

            return;
        }
        $this->save(['state' => 'done', 'endedAt' => self::now()] + $job);
        if ($job['to'] === 'here') {
            // Rows whose file is nowhere would keep the bucket's details for ever
            $this->project->db->run($this->project->sql('update {storage.objects} set place = ? where place = ?'), ['disk', 's3']);
            $this->project->db->run($this->project->sql('update {storage.object_versions} set place = ? where place = ?'), ['disk', 's3']);
            $this->project->db->run($this->project->sql('delete from {storage.s3_leftovers}'));
            $this->keep(null);
        }
    }

    /** Removes the files on this host that the bucket holds, and those that nothing needs */
    private function clear(array $job): void
    {
        $root = $this->project->path('files');
        $names = [];
        foreach (is_dir($root) ? scandir($root) : [] as $one) {
            if (strlen($one) !== 2 || strcmp($one, substr($job['cursor'], 0, 2)) < 0 || $one[0] === '.') {
                continue;
            }
            foreach (scandir("{$root}/{$one}") as $two) {
                foreach (strlen($two) === 2 && $two[0] !== '.' ? scandir("{$root}/{$one}/{$two}") : [] as $name) {
                    if (strlen($name) === 36 && strcmp($name, $job['cursor']) > 0) {
                        $names[] = $name;
                    }
                }
            }
            if (count($names) >= self::PAGE) {
                break;
            }
        }
        if ($names === []) {
            $this->save(['state' => 'done', 'endedAt' => self::now()] + $job);

            return;
        }
        foreach (array_chunk($names, self::PAGE) as $some) {
            $there = $this->there($job['cursor'], end($some));
            $marks = implode(', ', array_fill(0, count($some), '?'));
            $away = array_flip($this->project->db->column($this->project->sql("select version from {storage.objects} where place = 's3' and version in ({$marks}) union select version from {storage.object_versions} where place = 's3' and version in ({$marks})"), [...$some, ...$some]));
            $needed = array_flip($this->needed($some));
            foreach ($some as $version) {
                $path = $this->disk($version);
                // One without a row may belong to an upload that is about to write it
                $gone = isset($needed[$version]) ? isset($away[$version]) && ($there[$version] ?? -1) === @filesize($path) : @filemtime($path) < time() - 3600;
                $gone && @unlink($path) ? $job['result']['removed']++ : $job['result']['kept'] += isset($needed[$version]) ? 1 : 0;
            }
            $job['cursor'] = end($some);
        }
        $this->save($job);
    }

    /**
     * After rows came in from a backup: those whose file is on this host say so. A new project gets its own copies of
     * files that the project it was made from keeps in a bucket.
     */
    public function adopt(?Project $source = null): void
    {
        if ($this->isKnown()) {
            return;
        }
        $from = $source === null ? null : new self($source);
        for ($after = self::FIRST; ($versions = $this->next('s3', $after)) !== []; $after = end($versions)) {
            $here = [];
            foreach ($versions as $version) {
                $path = is_file($this->disk($version)) || $from === null || ! $from->isKnown() ? null : $from->fetch($version);
                $path === null || (new Disk($this->project))->keep($path, $version);
                is_file($this->disk($version)) && $here[] = $version;
            }
            $this->flip($here, 'disk');
        }
    }

    // ------------------------------------------------------------------ day by day

    /** Sends out files that came in, and removes from the bucket what no row needs any more */
    private function settle(float $until): void
    {
        $db = $this->project->db;
        for ($after = self::FIRST; $this->isOn() && microtime(true) < $until && ($versions = $this->next('disk', $after, 50)) !== []; $after = end($versions)) {
            foreach ($versions as $version) {
                if (microtime(true) > $until) {
                    break;
                }
                $path = $this->disk($version);
                if (is_file($path)) {
                    $this->send($version);
                } elseif ($this->bucket()->size("files/{$version}") === null) {
                    continue;
                }
                if ($this->flip([$version], 's3') === []) {
                    // It was deleted while it was on its way
                    $this->leave([$version]);
                }
                @unlink($path);
            }
        }
        while (microtime(true) < $until && ($gone = $db->column($this->project->sql('select version from {storage.s3_leftovers} order by version limit 500'))) !== []) {
            $needed = $this->needed($gone);
            $this->bucket()->deleteMany(array_map(fn ($version) => "files/{$version}", array_values(array_diff($gone, $needed))));
            $db->run($this->project->sql('delete from {storage.s3_leftovers} where version in ('.implode(', ', array_fill(0, count($gone), '?')).')'), $gone);
        }
    }

    /** Notes files for removal, as part of what the caller is changing. @param list<string> $versions */
    public function leave(array $versions): void
    {
        $versions = array_values(array_unique($versions));
        foreach (array_chunk($versions, 500) as $some) {
            $now = Time::now();
            $this->project->db->run($this->project->sql('delete from {storage.s3_leftovers} where version in ('.implode(', ', array_fill(0, count($some), '?')).')'), $some);
            $this->project->db->run($this->project->sql('insert into {storage.s3_leftovers} (version, created_at) values '.implode(', ', array_fill(0, count($some), '(?, ?)'))), array_merge(...array_map(fn ($version) => [$version, $now], $some)));
        }
    }
}
