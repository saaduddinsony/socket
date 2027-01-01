<?php

namespace Socket\Core\Backup;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Storage\Disk;
use Socket\Core\Support\Bucket;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Uuid;

/**
 * Copies of the backups in a storage outside this host. They are sealed here with the backup key before they leave.
 * An uploaded file never changes under its name, so it goes there once, however many backups hold it:
 *
 *   {folder}/{ID of the key}/files/{version}   one uploaded file
 *   {folder}/{ID of the key}/data/{backup}     tables, rows and settings of one backup
 *   {folder}/{ID of the key}/about/{backup}    what the backup is and which files it needs; written last
 */
final class Offsite
{
    public const KEEP_DAYS = 30;

    /** A file that no backup needs stays this long, since another server may be about to need it */
    private const LINGER = 2 * 86_400;

    private const INSIDE = '#^(schema\.sql\.gz|settings\.json|backup\.json|rows/[A-Za-z0-9_%.~-]+\.ndjson\.gz)$#D';

    public function __construct(private Project $project) {}

    private function config(): array
    {
        $config = $this->project->settings['backups']['offsite'] ?? [];

        return is_array($config) ? $config : [];
    }

    public function isOn(): bool
    {
        return ($this->config()['enabled'] ?? false) === true;
    }

    /** Backups from before this moment stay on the host alone */
    public function since(): int
    {
        return (int) ($this->config()['since'] ?? PHP_INT_MAX);
    }

    public function status(): array
    {
        $config = $this->config();

        return ['configured' => $config !== [], 'enabled' => $this->isOn(), 'endpoint' => $config['endpoint'] ?? null, 'bucket' => $config['bucket'] ?? null, 'region' => $config['region'] ?? null, 'prefix' => $config['prefix'] ?? null, 'accessKeyId' => $config['id'] ?? null, 'keyId' => $config['key_id'] ?? null, 'retentionDays' => self::KEEP_DAYS];
    }

    public function key(): ?string
    {
        $sealed = $this->config()['key'] ?? null;

        return $sealed === null ? null : Seal::open($this->project, 'backup-key', $sealed) ?? throw new Fail(500, 'sealed', 'The backup key cannot be opened. The seal key of this installation has changed.');
    }

    private function bucket(?array $config = null): Bucket
    {
        $config ??= $this->config();
        $secret = Seal::open($this->project, 'backup-storage', $config['secret'] ?? '') ?? throw new Fail(500, 'sealed', 'The secret key of the storage cannot be opened. Enter it again.');

        return new Bucket($config['endpoint'], $config['region'], $config['bucket'], $config['id'], $secret, true, ($config['prefix'] === '' ? '' : $config['prefix'].'/').$config['key_id'].'/', $this->project->url());
    }

    /** Tries the storage and keeps its details. @return ?string the backup key, when a new one was made */
    public function save(array $input): ?string
    {
        $old = $this->config();
        $text = fn (string $name) => is_string($input[$name] ?? null) ? trim($input[$name]) : '';
        $config = Bucket::check(['accessKey' => $input['accessKeyId'] ?? null, 'region' => $text('region') ?: 'us-east-1'] + $input, $this->project->url());
        $prefix = trim($text('prefix'), '/');
        if ($prefix !== '' && (! preg_match('#^[A-Za-z0-9._/-]{1,200}$#D', $prefix) || preg_match('#(^|/)\.{0,2}(/|$)#', $prefix))) {
            throw new Fail(400, 'invalid', 'The folder may have letters, digits, ".", "-", "_" and "/"');
        }
        $secret = $text('secretAccessKey');
        if ($secret === '' && ! isset($old['secret'])) {
            throw new Fail(400, 'missing', 'The secret access key is missing');
        }
        $given = $text('backupKey');
        $new = $given === '' && ! isset($old['key']) ? Sealed::newKey() : null;
        $key = $given ?: $new ?? $this->key();
        $config = ['enabled' => true, 'since' => $this->isOn() ? $this->since() : time(), 'prefix' => $prefix, 'secret' => $secret === '' ? $old['secret'] : Seal::close($this->project, 'backup-storage', $secret), 'key' => Seal::close($this->project, 'backup-key', $key), 'key_id' => Sealed::id($key)] + $config;
        $this->bucket($config)->try();
        $this->keep($config);
        $this->refresh();

        return $new;
    }

    private function keep(array $config): void
    {
        $this->project->host->refresh($this->project);
        $settings = $this->project->settings;
        $settings['backups'] = ['offsite' => $config] + ($settings['backups'] ?? []);
        $this->project->host->saveSettings($this->project, $settings);
    }

    public function disable(): void
    {
        $this->config() === [] || $this->keep(['enabled' => false] + $this->config());
    }

    // ------------------------------------------------------------------ what is there

    private function indexFile(): string
    {
        return $this->project->path('backups/offsite-index.json');
    }

    /** What was seen in the storage last. @return array<string,array{made_at:string,bytes:int,files:array}> */
    public function index(): array
    {
        $index = $this->isOn() ? json_decode((string) @file_get_contents($this->indexFile()), true) : null;

        return ($index['key_id'] ?? '') === ($this->config()['key_id'] ?? null) && is_array($index['backups'] ?? null) ? $index['backups'] : [];
    }

    private function saveIndex(array $backups): void
    {
        krsort($backups);
        $file = $this->indexFile();
        is_dir(dirname($file)) || @mkdir(dirname($file), 0700, true);
        $temporary = $file.bin2hex(random_bytes(3));
        file_put_contents($temporary, json_encode(['key_id' => $this->config()['key_id'], 'backups' => $backups])) !== false && rename($temporary, $file);
    }

    private function about(Bucket $bucket, string $name): ?array
    {
        $sealed = $bucket->get("about/{$name}");
        $about = $sealed === null ? null : json_decode((string) @gzdecode(Sealed::plain($this->key(), "about/{$name}", $sealed)), true);

        return is_array($about) && is_array($about['uploads'] ?? null) ? $about : null;
    }

    /** Looks again which backups the storage holds */
    public function refresh(): void
    {
        $bucket = $this->bucket();
        $known = $this->index();
        $found = [];
        foreach ($bucket->list('about/') as $path => $_) {
            $name = substr($path, 6);
            if (preg_match(Backups::NAME, $name)) {
                $about = $known[$name] ?? null;
                if ($about === null) {
                    $about = $this->about($bucket, $name);
                    $about = $about === null ? null : array_intersect_key($about, array_flip(['made_at', 'bytes', 'files', 'outside']));
                }
                $about === null || $found[$name] = $about;
            }
        }
        $this->saveIndex($found);
    }

    // ------------------------------------------------------------------ out

    /** Every file of a backup apart from the uploaded ones. @return array<string,string> name => path */
    private static function parts(string $folder): array
    {
        $parts = [];
        foreach (['schema.sql.gz', 'settings.json', ...array_map(fn ($path) => 'rows/'.basename($path), glob("{$folder}/rows/*") ?: []), 'backup.json'] as $name) {
            $parts[$name] = "{$folder}/{$name}";
        }

        return $parts;
    }

    /** @return \Closure():string the parts one after the other, each with its name and size before it */
    private static function pack(array $parts): \Closure
    {
        $open = null;

        return function () use (&$parts, &$open): string {
            while (true) {
                if ($open !== null) {
                    $piece = (string) fread($open, 262_144);
                    if ($piece !== '') {
                        return $piece;
                    }
                    fclose($open);
                    $open = null;
                }
                $name = array_key_first($parts);
                if ($name === null) {
                    return '';
                }
                $open = @fopen($parts[$name], 'rb') ?: throw new Fail(500, 'bad_backup', "A part of the backup cannot be read: {$name}");
                unset($parts[$name]);

                return pack('nJ', strlen($name), fstat($open)['size']).$name;
            }
        };
    }

    /** Sends a finished backup. Work that the host cut off goes on with the next file that is not there yet. */
    public function push(string $name, \Closure $tell): void
    {
        $bucket = $this->bucket();
        $key = $this->key();
        $folder = $this->project->path("backups/{$name}");
        $about = Copy::manifest($folder) ?? throw new Fail(400, 'bad_backup', 'This backup is not complete');
        $there = [];
        foreach ($bucket->list('files/') as $path => [$size]) {
            $there[substr($path, 6)] = $size;
        }
        $uploads = [];
        $files = is_dir("{$folder}/files") ? array_values(array_diff(scandir("{$folder}/files"), ['.', '..'])) : [];
        $bytes = 0;
        foreach ($files as $index => $version) {
            $tell('offsite', ['done' => $index, 'total' => count($files), 'unit' => 'files', 'bytes' => $bytes]);
            $path = "{$folder}/files/{$version}";
            $size = (int) filesize($path);
            $uploads[$version] = $size;
            if (($there[$version] ?? null) !== Sealed::size($size)) {
                $file = fopen($path, 'rb') ?: throw new Fail(500, 'bad_backup', 'A file of the backup cannot be read');
                $bucket->send("files/{$version}", Sealed::close($key, "files/{$version}", function () use ($file, $tell, $index, $files, &$bytes) {
                    $piece = (string) fread($file, 1_048_576);
                    $bytes += strlen($piece);
                    $tell('offsite', ['done' => $index, 'total' => count($files), 'unit' => 'files', 'bytes' => $bytes]);

                    return $piece;
                }), Sealed::size($size));
                fclose($file);
            }
        }
        $parts = self::parts($folder);
        $bucket->send("data/{$name}", Sealed::close($key, "data/{$name}", self::pack($parts)), array_sum(array_map(filesize(...), $parts)));
        // The last thing: without it the rest is not a backup
        $facts = array_intersect_key($about, array_flip(['made_at', 'bytes', 'files', 'outside']));
        $bucket->put("about/{$name}", Sealed::text($key, "about/{$name}", gzencode(json_encode($facts + ['format' => 1, 'engine' => $about['engine'], 'version' => $about['version'], 'uploads' => (object) $uploads]))));
        $this->saveIndex([$name => $facts] + $this->index());
        $tell('offsite', ['done' => count($files), 'total' => count($files), 'unit' => 'files', 'bytes' => $bytes]);
        $this->sweep($bucket);
    }

    /** Removes scheduled backups that are too old, and then files that no backup needs */
    private function sweep(Bucket $bucket): void
    {
        foreach (array_keys($this->index()) as $name) {
            if (str_ends_with($name, 'scheduled') && strtotime(substr($name, 7, 16)) < time() - self::KEEP_DAYS * 86_400) {
                $this->remove($name);
            }
        }
        $left = $this->project->path('backups/offsite-sweep.json');
        if (! is_file($left)) {
            return;
        }
        $needed = [];
        foreach ($bucket->list('about/') as $path => $_) {
            // One that cannot be read may need any file
            $needed += ($this->about($bucket, substr($path, 6)) ?? throw new Fail(502, 'storage', 'A backup in the off-server storage cannot be read, so nothing was cleaned up there'))['uploads'];
        }
        foreach ($bucket->list('files/') as $path => [, $at]) {
            if (! isset($needed[substr($path, 6)]) && $at < time() - self::LINGER) {
                $bucket->delete($path);
            }
        }
        $bucket->sweep();
        @unlink($left);
    }

    public function remove(string $name): void
    {
        $bucket = $this->bucket();
        $bucket->delete("about/{$name}");
        $bucket->delete("data/{$name}");
        $this->saveIndex(array_diff_key($this->index(), [$name => 1]));
        @file_put_contents($this->project->path('backups/offsite-sweep.json'), '{}');
    }

    // ------------------------------------------------------------------ in

    /** Brings a backup back to this host, where it is then like one that was made here */
    public function pull(string $name, \Closure $tell): void
    {
        $bucket = $this->bucket();
        $key = $this->key();
        $about = $this->about($bucket, $name) ?? throw new Fail(404, 'not_found', 'The off-server storage does not hold this backup any more');
        $folder = $this->project->path("backups/{$name}");
        foreach ([$folder, "{$folder}/rows", "{$folder}/files"] as $one) {
            is_dir($one) || @mkdir($one, 0700, true) || throw new Fail(500, 'internal', 'The folder for backups cannot be written. Check its permissions.');
        }
        $write = function ($file, string $piece) {
            if (fwrite($file, $piece) !== strlen($piece)) {
                throw new Fail(507, 'no_space', 'There is no room left on this server for the backup');
            }
        };
        $disk = new Disk($this->project);
        $done = $bytes = 0;
        foreach ($about['uploads'] as $version => $size) {
            $tell('fetch', ['done' => $done++, 'total' => count($about['uploads']), 'unit' => 'files', 'bytes' => $bytes]);
            $version = Uuid::normal((string) $version) ?? throw new Fail(400, 'bad_backup', 'This backup names a file that is none');
            $to = "{$folder}/files/{$version}";
            $here = $disk->path($version);
            if ((is_file($to) && filesize($to) === $size) || (is_file($here) && filesize($here) === $size && (@link($here, $to) || @copy($here, $to)))) {
                continue;
            }
            $file = fopen("{$to}.part", 'wb');
            [$take, $end] = Sealed::open($key, "files/{$version}", function (string $piece) use ($file, $write, &$bytes, $tell, $done, $about) {
                $write($file, $piece);
                $bytes += strlen($piece);
                $tell('fetch', ['done' => $done - 1, 'total' => count($about['uploads']), 'unit' => 'files', 'bytes' => $bytes]);
            });
            if (! $bucket->read("files/{$version}", $take)) {
                throw new Fail(400, 'bad_backup', 'A file of this backup is missing in the off-server storage');
            }
            $end();
            fclose($file);
            rename("{$to}.part", $to);
        }
        $this->unpack($bucket, $key, $name, $folder, $write);
        $this->mark($name);
        $tell('fetch', ['done' => $done, 'total' => count($about['uploads']), 'unit' => 'files', 'bytes' => $bytes]);
    }

    private function unpack(Bucket $bucket, string $key, string $name, string $folder, \Closure $write): void
    {
        $left = '';
        $file = null;
        $size = 0;
        $last = '';
        $take = function (string $piece) use (&$left, &$file, &$size, &$last, $folder, $write) {
            $left .= $piece;
            while ($left !== '') {
                if ($file === null) {
                    $head = strlen($left) < 10 ? null : unpack('nname/Jsize', $left);
                    if ($head === null || strlen($left) < 10 + $head['name']) {
                        return;
                    }
                    $last = substr($left, 10, $head['name']);
                    if (! preg_match(self::INSIDE, $last)) {
                        throw new Fail(400, 'bad_backup', 'This backup holds a part that belongs to none');
                    }
                    $left = substr($left, 10 + $head['name']);
                    $size = $head['size'];
                    // The part that makes it a backup comes last, and gets its name when all is there
                    $file = fopen("{$folder}/{$last}".($last === 'backup.json' ? '.part' : ''), 'wb') ?: throw new Fail(500, 'internal', 'The folder for backups cannot be written. Check its permissions.');
                }
                $part = substr($left, 0, $size);
                $write($file, $part);
                $left = substr($left, strlen($part));
                $size -= strlen($part);
                if ($size > 0) {
                    return;
                }
                fclose($file);
                $file = null;
            }
        };
        [$open, $end] = Sealed::open($key, "data/{$name}", $take);
        if (! $bucket->read("data/{$name}", $open)) {
            throw new Fail(400, 'bad_backup', 'The off-server storage does not hold all of this backup');
        }
        $end();
        if ($file !== null || $left !== '' || $last !== 'backup.json') {
            throw new Fail(400, 'bad_backup', 'This backup is not complete');
        }
        rename("{$folder}/backup.json.part", "{$folder}/backup.json");
    }

    // ------------------------------------------------------------------ how it went

    private function stateFile(string $name): string
    {
        return $this->project->path("backups/{$name}.offsite.json");
    }

    /** @return array{state?:string,error?:string,at?:int,tries?:int} */
    public function state(string $name): array
    {
        $state = json_decode((string) @file_get_contents($this->stateFile($name)), true);

        return is_array($state) ? $state : [];
    }

    public function mark(string $name, string $state = 'done', ?string $error = null): void
    {
        @file_put_contents($this->stateFile($name), json_encode(['state' => $state, 'error' => $error, 'at' => time(), 'tries' => $state === 'done' ? 0 : ($this->state($name)['tries'] ?? 0) + ($state === 'trying' ? 1 : 0)]));
    }

    public function forget(string $name): void
    {
        @unlink($this->stateFile($name));
    }

    /** Whether a backup on this host should be there and is not. After each try that failed it waits longer. */
    public function owes(string $name): bool
    {
        if (! $this->isOn() || strtotime(substr($name, 7, 16)) < $this->since() - 1) {
            return false;
        }
        $state = $this->state($name);

        return ($state['state'] ?? '') !== 'done' && ($state['at'] ?? 0) < time() - 60 * min(360, ($state['tries'] ?? 0) ** 2);
    }
}
