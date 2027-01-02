<?php

namespace App\Socket;

use Socket\Core\Backup\Backups;
use Socket\Core\Fail;
use ZipArchive;

/**
 * Puts a newer package in the place of this one when an owner presses the button: a backup of every project, the
 * download, the comparison with its checksum, and the new program beside the old one. Only then two folders change
 * their names, which index.php does, because it is there whatever happens to the program.
 *
 * A host may stop a request at any moment. So the work is cut into short pieces, each of which writes down how far it
 * came, and the next request or the cron goes on from there. Until the folders change their names, the program that
 * runs is never touched. What belongs to the owner lies outside the program, and no step writes there but the backup.
 */
final class Updater
{
    public const HAND = 'By hand it always works: download the zip from the release page, and extract it over this one in your host\'s file manager. The database, files, settings and keys stay as they are.';

    private const PIECE = 4 << 20;

    /** What a package may hold at most */
    private const MOST = ['zip' => 300 << 20, 'files' => 40_000, 'all' => 1 << 30, 'one' => 200 << 20];

    /** Files beside the program's folder that come with a package */
    private const FRONT = ['.htaccess', '.user.ini', 'INSTALL.txt', 'index.php'];

    private const STEPS = ['backup' => 'Backing up every project', 'sum' => 'Downloading the new version', 'download' => 'Downloading the new version', 'check' => 'Comparing the download with its checksum', 'unpack' => 'Unpacking the new version', 'ready' => 'Starting the new version', 'started' => 'Starting the new version'];

    /** Another try may help */
    private const AGAIN = 1;

    public function __construct(private Install $install, private Projects $projects, private Host $host, private Releases $releases) {}

    // ------------------------------------------------------------------ what the dashboard asks

    /** @param bool $owner whether an owner asks. Others learn which version runs and what it brought, and are offered nothing. */
    public function status(bool $owner, bool $ask = false): array
    {
        $owner && $ask && $this->releases->look();
        $job = $this->job();
        if (($job['state'] ?? '') === 'running' || $this->leftovers() !== []) {
            $this->host->later(fn () => $this->tick(self::early() ? 25 : 4));
        } elseif ($this->releases->due()) {
            // After the answer, so that a slow or closed way to GitHub holds no page up
            $this->host->later(fn () => $this->releases->look());
        }
        $known = $this->releases->known();
        $latest = $this->releases->latest();
        $newer = $latest !== null && $latest['package'] > (int) Package::number();
        if (! $owner) {
            $latest = $newer ? null : $latest;
            $newer = false;
        }
        $reason = $owner ? $this->cannot() ?? ($newer ? self::manual($latest) : null) : 'Only an owner can update Socket.';

        return [
            'currentVersion' => Package::name(), 'checkEnabled' => Releases::enabled() && Package::number() !== null,
            'latest' => $latest === null ? null : ['version' => Releases::name($latest), 'publishedAt' => $latest['at'], 'notes' => $latest['notes'], 'url' => Releases::page($latest), 'manualReason' => self::manual($latest)],
            'updateAvailable' => $newer, 'checkedAt' => isset($known['at']) ? gmdate('Y-m-d\TH:i:s\Z', $known['at']) : null, 'checkError' => $owner ? $known['error'] ?? null : null,
            'canInstall' => $newer && $reason === null, 'cannotInstallReason' => $reason, 'job' => self::shown($job),
        ];
    }

    private static function shown(?array $job): array
    {
        return $job === null ? ['state' => 'idle'] : array_intersect_key($job, array_flip(['state', 'version', 'from', 'step', 'steps', 'error', 'rolledBack', 'startedAt', 'finishedAt', 'note']));
    }

    /** What the list of problems says, where there is something newer */
    public function newer(): ?array
    {
        $latest = Releases::enabled() && Package::number() !== null ? $this->releases->latest() : null;

        return $latest !== null && $latest['package'] > (int) Package::number() ? $latest : null;
    }

    private static function early(): bool
    {
        return function_exists('fastcgi_finish_request') || function_exists('litespeed_finish_request');
    }

    private static function manual(array $release): ?string
    {
        return $release['whole'] === false ? 'The files of this release don\'t have the names that they should have, so the button doesn\'t touch them. '.self::HAND : null;
    }

    /** Why the button cannot work here, in words for the owner */
    private function cannot(): ?string
    {
        [$root, $web] = [$this->install->root, $this->install->web];
        $why = match (true) {
            Package::number() === null || $root !== "{$web}/system" => 'This copy of Socket doesn\'t run from a package, so there is nothing to put a new one over. Update it the way you put it here.',
            is_link($root) || ! is_writable($root) || ! is_writable($web) => 'This host doesn\'t let Socket change its own program files.',
            ! $this->mine() => 'The program\'s files belong to another account of this server than the one that PHP runs as here.',
            str_starts_with($this->install->data.'/', $root.'/') => 'Your data lies inside the program\'s folder, which an update replaces.',
            ! class_exists(ZipArchive::class) => 'PHP\'s extension "zip" is off here. Turn it on in your hosting panel, where you choose the PHP version.',
            ! function_exists('curl_init') => 'PHP\'s extension "curl" is off here. Turn it on in your hosting panel, where you choose the PHP version.',
            ! Gate::works() => 'This host has no file locks, and without them a visitor could meet half of the new version.',
            $this->sums() === [] || self::sum((string) @file_get_contents("{$web}/index.php")) !== $this->sums()['index.php'] => 'The file index.php is not the one that came with this package.',
            default => null,
        };

        return $why === null ? null : (str_ends_with($why, 'put it here.') ? $why : "{$why} ".self::HAND);
    }

    /** What another account made here, the owner could no longer change by hand. A cron that runs as root is one. */
    private function mine(): bool
    {
        return ! function_exists('posix_geteuid') || @fileowner("{$this->install->web}/index.php") === posix_geteuid();
    }

    /** Begins an update to the version that the owner saw */
    public function start(string $version): array
    {
        $lock = $this->lock();
        if ($lock === null || ($this->job()['state'] ?? '') === 'running') {
            throw new Fail(409, 'busy', 'An update is running already');
        }
        $latest = $this->releases->latest();
        if ($latest === null || Releases::name($latest) !== $version || $latest['package'] <= (int) Package::number()) {
            throw new Fail(409, 'outdated', 'That is not the newest version any more. Look again for updates first');
        }
        if (($why = $this->cannot() ?? self::manual($latest)) !== null) {
            throw new Fail(400, 'not_possible', $why);
        }
        $room = function_exists('disk_free_space') ? @disk_free_space($this->install->web) : false;
        if ($room !== false && $room < 400e6) {
            throw new Fail(400, 'no_room', 'An update needs about 400 MB of room for a while, and only '.round($room / 1e6).' MB are free');
        }
        $job = ['id' => bin2hex(random_bytes(6)), 'state' => 'running', 'version' => $version, 'from' => Package::name(), 'number' => (int) Package::number(), 'release' => array_diff_key($latest, ['notes' => 1]), 'stage' => 'backup', 'step' => self::STEPS['backup'], 'steps' => [['step' => self::STEPS['backup'], 'at' => self::now()]],
            'error' => null, 'rolledBack' => null, 'startedAt' => self::now(), 'finishedAt' => null, 'folder' => 'data-update-'.bin2hex(random_bytes(10)).'x', 'backups' => [], 'at' => 0, 'tries' => 0, 'after' => 0, 'note' => null];
        $this->save($job);
        $this->host->later(function () use ($lock) {
            fclose($lock);
            $this->tick(self::early() ? 25 : 4);
        });

        return ['job' => self::shown($job)];
    }

    // ------------------------------------------------------------------ the work

    /** Goes on with an update for about so many seconds, or tidies up after one. Anybody may call it at any time. */
    public function tick(int $seconds): void
    {
        if (Package::number() === null || ! $this->mine() || (($this->job()['state'] ?? '') !== 'running' && $this->leftovers() === [])) {
            return;
        }
        $lock = $this->lock();
        if ($lock === null) {
            return;
        }
        @set_time_limit($seconds + 300);
        ignore_user_abort(true);
        $until = microtime(true) + $seconds;
        $job = $this->job();
        if (($job['state'] ?? '') === 'running') {
            clearstatcache();
            $mark = [$job['stage'], $job['at'], $job['backups'], (int) @filesize($this->zip())];
            $job['stopped'] = ($job['mark'] ?? null) === $mark ? $job['stopped'] + 1 : 0;
            $job['mark'] = $mark;
            if ($job['stopped'] > 15) {
                $job = $this->failed($job, 'This host stopped the work again and again at the same place. Let its cron run Socket\'s command every minute, see Settings, General: work that cron starts may usually take longer.');
            }
            try {
                $this->save($job);
            } catch (\RuntimeException) {
                $job = $this->failed($job, 'There is no room left on the disk, so the update ended and took its files away.');
                $this->save($job);
            }
        }
        while (($job['state'] ?? '') === 'running' && microtime(true) < $until && $job['after'] <= time()) {
            $stage = $job['stage'];
            try {
                $went = $this->step($job, $until);
                $job['tries'] = $went ? 0 : $job['tries'];
            } catch (\Throwable $error) {
                $went = false;
                if ($error->getCode() === self::AGAIN && ++$job['tries'] < 8) {
                    $job['after'] = time() + 10 * $job['tries'];
                } else {
                    $job = $this->failed($job, $error->getMessage());
                }
            }
            if ($job['stage'] !== $stage && $job['state'] === 'running' && $job['step'] !== self::STEPS[$job['stage']]) {
                $job['step'] = self::STEPS[$job['stage']];
                $job['steps'][] = ['step' => $job['step'], 'at' => self::now()];
            }
            $this->save($job);
            if (! $went) {
                break;
            }
            if ($job['stage'] === 'started' && $job['state'] === 'running') {
                // index.php does the rest with the next request. This one holds the door shut, so it ends now.
                exit(0);
            }
        }
        if (($job['state'] ?? '') === 'running') {
            // It ended by itself, so nobody stopped it
            unset($job['mark']);
            $this->save($job);
        } else {
            $this->tidy($until);
        }
    }

    /** One piece. @return bool whether it got further, so that the next piece may begin */
    private function step(array &$job, float $until): bool
    {
        if ($job['stage'] !== 'started' && $job['number'] !== (int) Package::number()) {
            throw new \RuntimeException('Another package was put here by hand in the meantime.');
        }

        return match ($job['stage']) {
            'backup' => $this->backup($job),
            'sum' => $this->askSum($job),
            'download' => $this->download($job, $until),
            'check' => $this->check($job),
            'unpack' => $this->unpack($job, $until),
            'ready' => $this->change($job),
            'started' => $this->ended($job),
        };
    }

    /** Every project has a backup of its own before anything else begins */
    private function backup(array &$job): bool
    {
        foreach ($this->projects->all() as $entry) {
            $ref = $entry['ref'];
            if (($job['backups'][$ref] ?? null) === true) {
                continue;
            }
            $project = $this->projects->find($ref) ?? throw new \RuntimeException("The project {$entry['name']} could not be opened, so it has no backup.");
            $backups = new Backups($project);
            if (! isset($job['backups'][$ref])) {
                try {
                    $backups->make('manual');
                } catch (Fail $busy) {
                    // Another backup or a restore is under way. It ends first.
                    $job['after'] = time() + 5;

                    return false;
                }
                $job['backups'][$ref] = $backups->status()['job']['id'];
                $this->save($job);
            }
            $backups->work();
            $about = $backups->status()['job'];
            if (($about['id'] ?? null) !== $job['backups'][$ref] || $about['state'] === 'failed') {
                if (($job['redo'] = ($job['redo'] ?? 0) + 1) < 3) {
                    // The host may have stopped it in the middle
                    unset($job['backups'][$ref]);

                    return true;
                }
                throw new \RuntimeException("The backup of {$entry['name']} did not work, so nothing was changed. ".($about['error'] ?? ''));
            }
            if ($about['state'] !== 'done') {
                return false;
            }
            $job['backups'][$ref] = true;

            return true;
        }
        $job['stage'] = 'sum';

        return true;
    }

    private function askSum(array &$job): bool
    {
        [$zip, $name] = Releases::names($job['release']);
        $answer = Fetch::get(Releases::address($job['release'], $name), [], 1000);
        $this->arrived($answer, $name);
        if (! preg_match('/^([0-9a-f]{64})(?:[ \t]+\*?([^\s]+))?\s*$/D', $answer['body'], $m) || ! in_array($m[2] ?? $zip, ['', $zip], true)) {
            throw new \RuntimeException("The file {$name} of this release doesn't hold the checksum of {$zip}.");
        }
        if ($job['release']['digest'] !== null && $job['release']['digest'] !== $m[1]) {
            throw new \RuntimeException('GitHub names another checksum for the zip than the release does, so it was not downloaded.');
        }
        @unlink($this->zip());
        $job['sum'] = $m[1];
        $job['stage'] = 'download';

        return true;
    }

    private function arrived(array $answer, string $name): void
    {
        if ($answer['status'] === 404) {
            throw new \RuntimeException("This release has no file with the name {$name}, so the button can't use it.");
        }
        if ($answer['status'] !== 200 && $answer['status'] !== 206) {
            throw new \RuntimeException($answer['status'] === 0 ? 'The download from GitHub broke off: '.$answer['error'].'.' : "GitHub answered {$answer['status']}.", self::AGAIN);
        }
    }

    /** Takes the next piece. What a broken line brought stays, and the next try goes on behind it. */
    private function download(array &$job, float $until): bool
    {
        [$name] = Releases::names($job['release']);
        clearstatcache();
        $have = (int) @filesize($this->zip());
        $size = $job['size'] ?? null;
        if ($size !== null && $have >= $size) {
            $job['stage'] = 'check';

            return true;
        }
        $file = @fopen($this->zip(), 'ab') ?: throw new \RuntimeException('The download could not be saved.');
        $most = self::MOST['zip'];
        $got = 0;
        $answer = Fetch::get(Releases::address($job['release'], $name), ['range' => "bytes={$have}-".($have + self::PIECE - 1)], 2000, 60_000, function (string $part) use ($file, $have, $most, &$got) {
            if ($have + $got + strlen($part) > $most) {
                throw new \RuntimeException('The download is larger than a package can be.');
            }
            if (@fwrite($file, $part) !== strlen($part)) {
                throw new \RuntimeException('There is no room left for the download.');
            }
            $got += strlen($part);
        });
        fclose($file);
        $range = $answer['headers']['content-range'] ?? '';
        // A line that broke off has no status, and what it brought until then is good
        if (in_array($answer['status'], [0, 206], true) && preg_match('#^bytes (\d+)-\d+/(\d+)$#D', $range, $m) && (int) $m[1] === $have && ($size === null || $size === (int) $m[2])) {
            $job['size'] = (int) $m[2];
        } elseif ($answer['status'] === 200 && $have === 0) {
            // It sent everything at once
            $job['size'] = $got;
        } elseif ($got > 0) {
            // Something that doesn't belong behind what is here
            @unlink($this->zip());
            throw new \RuntimeException('GitHub sent another part of the file than the one asked for.', self::AGAIN);
        } else {
            $answer['status'] = $answer['status'] === 206 ? 0 : $answer['status'];
        }
        $got === 0 && $this->arrived($answer, $name);

        return $got > 0;
    }

    private function check(array &$job): bool
    {
        if (! hash_equals($job['sum'], (string) @hash_file('sha256', $this->zip()))) {
            @unlink($this->zip());
            throw new \RuntimeException('The download is not the file that the release describes: its checksum is another one. It was deleted, and nothing was changed.');
        }
        $job['at'] = 0;
        $job['stage'] = 'unpack';

        return true;
    }

    private function unpack(array &$job, float $until): bool
    {
        $folder = $this->folder($job);
        $zip = new ZipArchive;
        if ($zip->open($this->zip(), ZipArchive::RDONLY) !== true || $zip->numFiles > self::MOST['files']) {
            throw new \RuntimeException('The zip could not be opened.');
        }
        if ($job['at'] === 0) {
            $this->look($zip);
            foreach (['', '/new', '/front'] as $inside) {
                if (! is_dir($folder.$inside) && ! @mkdir($folder.$inside, 0755)) {
                    throw new \RuntimeException('Socket cannot make a folder beside its program.');
                }
            }
            file_put_contents("{$folder}/.htaccess", "Require all denied\n");
            file_put_contents("{$folder}/index.html", '');
        }
        $begun = $job['at'];
        $noted = microtime(true);
        for ($index = $begun; $index < $zip->numFiles; $index++) {
            if (microtime(true) > $until && $index > $begun) {
                break;
            }
            if (microtime(true) > $noted + 0.5) {
                // A host that stops this program costs half a second of work
                $noted = microtime(true);
                $job['at'] = $index;
                $this->save($job);
            }
            $about = $zip->statIndex($index);
            $target = self::place($about['name']);
            if ($target === null) {
                continue;
            }
            $path = "{$folder}/{$target}";
            if (! is_dir(dirname($path)) && ! @mkdir(dirname($path), 0755, true)) {
                throw new \RuntimeException('There is no room left to unpack the new version.');
            }
            $body = $zip->getFromIndex($index);
            if ($body === false || strlen($body) !== $about['size']) {
                throw new \RuntimeException('The zip is damaged at '.basename($target).'.');
            }
            if (@file_put_contents($path, $body) !== $about['size']) {
                throw new \RuntimeException('There is no room left to unpack the new version.');
            }
            @chmod($path, 0644);
        }
        $job['at'] = $index;
        if ($index === $zip->numFiles) {
            $this->whole($job);
            $job['stage'] = 'ready';
        }

        return true;
    }

    /** Looks through the whole list before the first file is written */
    private function look(ZipArchive $zip): void
    {
        $all = 0;
        for ($index = 0; $index < $zip->numFiles; $index++) {
            $about = $zip->statIndex($index);
            self::place($about['name']);
            $all += $about['size'];
            $system = $kind = 0;
            if ($zip->getExternalAttributesIndex($index, $system, $kind) && $system === ZipArchive::OPSYS_UNIX && ! in_array(($kind >> 16) & 0170000, [0, 0100000, 0040000], true)) {
                throw new \RuntimeException('The zip holds something that is neither a file nor a folder.');
            }
            if ($about['size'] > self::MOST['one'] || $all > self::MOST['all']) {
                throw new \RuntimeException('The zip holds more than a package can.');
            }
        }
    }

    /** Where a name of the zip goes below the folder of this update, null for a folder. Anything unusual ends the update. */
    private static function place(string $name): ?string
    {
        $parts = explode('/', rtrim($name, '/'));
        if (preg_match('/[\x00-\x1f\x7f\\\\:]/', $name) || strlen($name) > 400 || $parts[0] !== 'socket' || array_intersect($parts, ['', '.', '..']) !== []) {
            throw new \RuntimeException('The zip holds a name that no package has.');
        }
        if (str_ends_with($name, '/')) {
            return null;
        }
        if (($parts[1] ?? '') === 'system' && isset($parts[2])) {
            return 'new/'.implode('/', array_slice($parts, 2));
        }
        if (count($parts) === 2 && in_array($parts[1], self::FRONT, true)) {
            return "front/{$parts[1]}.txt";
        }
        throw new \RuntimeException('The zip holds a file that no package has: '.mb_scrub(mb_substr($parts[1] ?? '', 0, 60)));
    }

    /** What was unpacked must be the package that was asked for. It is read as text here, and not run. */
    private function whole(array $job): void
    {
        $folder = $this->folder($job);
        $about = (string) @file_get_contents("{$folder}/new/package.php");
        $says = fn (string $name) => preg_match("/'{$name}' => '([^']*)'/", $about, $m) ? $m[1] : null;
        if ($says('package') !== (string) $job['release']['package'] || $says('version') !== $job['release']['version']) {
            throw new \RuntimeException('The zip holds another package than its name says.');
        }
        if (version_compare(PHP_VERSION, $says('php') ?? '8.3', '<')) {
            throw new \RuntimeException('The new version needs PHP '.$says('php').' or newer, and this website runs '.PHP_VERSION.'. Choose a newer one in your hosting panel first.');
        }
        foreach (['new/vendor/autoload.php', 'new/bootstrap/app.php', 'new/app/Socket/Updater.php', 'new/front.php', 'new/dashboard/pages.json', 'front/index.php.txt'] as $file) {
            if (! is_file("{$folder}/{$file}")) {
                throw new \RuntimeException('The zip is not whole: '.basename($file, '.txt').' is missing.');
            }
        }
    }

    // ------------------------------------------------------------------ the change

    /** Waits until nobody uses the program, and leaves the rest to index.php */
    private function change(array &$job): bool
    {
        $folder = $this->folder($job);
        $note = "{$this->install->root}/data-folder.php";
        if (is_file($note) && ! @copy($note, "{$folder}/new/data-folder.php")) {
            throw new \RuntimeException('There is no room left to finish the update.');
        }
        $kept = $this->front($folder);
        $change = ['folder' => $job['folder'], 'from' => (string) $job['number'], 'to' => (string) $job['release']['package']];
        if (! Gate::write('wait', $change)) {
            throw new \RuntimeException('Socket cannot write beside its program.');
        }
        if (! Gate::alone(microtime(true) + 10)) {
            @unlink(Gate::note());
            Gate::enter();
            throw new \RuntimeException('There were requests all the time that took too long to end, so the new version could not be put in its place. Try again when less is going on.', self::AGAIN);
        }
        $job['stage'] = 'started';
        $job['note'] = $kept === [] ? null : 'You changed '.implode(' and ', $kept).' yourself, so the new version left '.(count($kept) === 1 ? 'it' : 'them').' as you wrote '.(count($kept) === 1 ? 'it' : 'them').'. The package holds its own.';
        $this->save($job);
        if (! Gate::write('swap', $change)) {
            @unlink(Gate::note());
            $job['stage'] = 'ready';
            throw new \RuntimeException('There is no room left to finish the update.');
        }

        return true;
    }

    /** index.php is done, or was never asked */
    private function ended(array &$job): bool
    {
        clearstatcache();
        if (is_file(Gate::note())) {
            return false;
        }
        $folder = $this->folder($job);
        if (is_dir("{$folder}/new")) {
            // It broke off before the folders changed their names
            $job['stage'] = 'ready';
            throw new \RuntimeException('The new version could not be put in its place.', self::AGAIN);
        }
        $works = (int) Package::number() === $job['release']['package'];
        if (! $works) {
            $said = json_decode(explode("\n", (string) @file_get_contents("{$folder}/result.php"), 2)[1] ?? '', true);
            throw new \RuntimeException('The new version did not start here, so the one from before is back. '.(is_string($said['why'] ?? null) ? 'It said: '.mb_scrub($said['why']) : ''));
        }
        $job = ['state' => 'done', 'step' => null, 'finishedAt' => self::now(), 'rolledBack' => null, 'from' => $job['from']] + $job;
        $this->host->log('updates', 'info', "Socket was updated from {$job['from']} to {$job['version']}", ['ref' => 'default']);

        return true;
    }

    /**
     * The files beside the program. Hosts write lines of their own into .htaccess and .user.ini, between marks. Those
     * come along. A file that the owner changed stays as it is. @return list<string> the files that stay
     */
    private function front(string $folder): array
    {
        $stay = [];
        foreach ($this->sums() as $name => $sum) {
            $new = "{$folder}/front/{$name}.txt";
            if (! in_array($name, self::FRONT, true) || ! is_file($new)) {
                continue;
            }
            $here = @file_get_contents("{$this->install->web}/{$name}");
            $body = (string) file_get_contents($new);
            $blocks = [];
            $plain = $here === false ? '' : (string) preg_replace_callback('/^[#;]+[ \t]*(?:php -- )?BEGIN\b[^\n]*\n.*?^[#;]+[ \t]*(?:php -- )?END\b[^\n]*(?:\n|\z)/ms', function ($m) use (&$blocks) {
                $blocks[] = rtrim($m[0]);

                return '';
            }, str_replace("\r\n", "\n", $here));
            if ($here === false || self::sum($here) === self::sum($body)) {
                @unlink($new);
            } elseif (self::sum($here) === $sum) {
                // As it came with the last package
            } elseif (self::sum($plain) === $sum) {
                $body = rtrim($body)."\n\n".implode("\n\n", $blocks)."\n";
                if (@file_put_contents($new, $body) !== strlen($body)) {
                    throw new \RuntimeException('There is no room left to finish the update.');
                }
            } else {
                @unlink($new);
                self::sum($body) === $sum || $stay[] = $name;
            }
        }

        return $stay;
    }

    /** The checksums of those files as this package brought them @return array<string,string> */
    private function sums(): array
    {
        $file = "{$this->install->root}/front.php";

        return is_file($file) ? (array) require $file : [];
    }

    /** Ends of lines don't count: some ways to upload a file change them */
    public static function sum(string $text): string
    {
        return hash('sha256', trim(str_replace("\r\n", "\n", $text)));
    }

    /** For build.sh: writes those checksums into a package. */
    public static function pack(string $top): void
    {
        $sums = array_map(fn ($name) => self::sum((string) file_get_contents("{$top}/{$name}")), array_combine(self::FRONT, self::FRONT));
        file_put_contents("{$top}/system/front.php", '<?php return '.var_export($sums, true).";\n");
    }

    /**
     * Whether this program works here. index.php of the version before asks it with the first request, while all others
     * wait. Whatever it throws brings the old program back. @param array{to?:string} $change
     */
    public static function prove(array $change): void
    {
        if (Package::number() !== ($change['to'] ?? null)) {
            throw new \RuntimeException('PHP still runs another version.');
        }
        $install = Install::here();
        if (! $install->done()) {
            throw new \RuntimeException('It did not find the settings of this installation.');
        }
        if (! is_file("{$install->root}/dashboard/pages.json")) {
            throw new \RuntimeException('The dashboard is missing.');
        }
        $projects = app(Projects::class);
        foreach ($projects->all() as $entry) {
            // Opening it brings its own tables up to date
            $project = $projects->find($entry['ref']) ?? throw new \RuntimeException("The project {$entry['name']} did not open.");
            $project->db->value($project->sql('select count(*) from {auth.users}'));
        }
    }

    // ------------------------------------------------------------------ afterwards

    private function failed(array $job, string $why): array
    {
        if (! is_file(Gate::note())) {
            // Before anything is written down: a full disk may be full of this
            @unlink($this->zip());
            self::wipe($this->folder($job), microtime(true) + 10);
        }
        $this->host->log('updates', 'error', "The update to {$job['version']} ended: {$why}", ['ref' => 'default']);

        return ['state' => 'failed', 'error' => mb_substr($why, 0, 1000), 'rolledBack' => (int) Package::number() === $job['number'], 'finishedAt' => self::now()] + $job;
    }

    /** @return list<string> what an update left: only names that this class gives, and never while a change is under way */
    private function leftovers(): array
    {
        clearstatcache(true, Gate::note());
        if (Package::number() === null || is_file(Gate::note())) {
            return [];
        }
        $folders = array_filter(glob("{$this->install->web}/data-update-*x", GLOB_ONLYDIR) ?: [], fn ($path) => preg_match('/^data-update-[0-9a-f]{20}x$/D', basename($path)) && ! is_link($path));

        return [...$folders, ...(is_file($this->zip()) ? [$this->zip()] : [])];
    }

    private function tidy(float $until): void
    {
        foreach ($this->leftovers() as $path) {
            if (is_file($path)) {
                @unlink($path);

                continue;
            }
            if (is_dir("{$path}/old/dashboard")) {
                // Copies that the web server hands out by itself belong to the version before. The new one makes its own.
                foreach (['_next', 'monaco-editor', 'pglite'] as $part) {
                    if (! self::wipe("{$path}/old/dashboard/{$part}", $until, fn (string $inside) => is_link($copy = "{$this->install->web}/{$part}/{$inside}") || (is_dir($copy) ? @rmdir($copy) : @unlink($copy)))) {
                        return;
                    }
                    @rmdir("{$this->install->web}/{$part}");
                }
            }
            if (! self::wipe($path, $until)) {
                return;
            }
        }
    }

    /** @param ?\Closure(string):mixed $also is told each name below the folder, before it goes @return bool whether all of it is gone */
    private static function wipe(string $folder, float $until, ?\Closure $also = null): bool
    {
        if (! is_dir($folder) || is_link($folder)) {
            return true;
        }
        foreach (new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($folder, \FilesystemIterator::SKIP_DOTS), \RecursiveIteratorIterator::CHILD_FIRST) as $path => $file) {
            if (microtime(true) > $until) {
                return false;
            }
            $also && $also(substr($path, strlen($folder) + 1));
            $file->isDir() && ! $file->isLink() ? @rmdir($path) : @unlink($path);
        }

        return @rmdir($folder);
    }

    // ------------------------------------------------------------------ what it knows

    private function folder(array $job): string
    {
        return "{$this->install->web}/{$job['folder']}";
    }

    private function zip(): string
    {
        return $this->install->path('update.zip');
    }

    /** @return resource|null one works, and the others leave it alone */
    private function lock()
    {
        $lock = @fopen($this->install->path('update.lock'), 'c');

        return $lock !== false && flock($lock, LOCK_EX | LOCK_NB) ? $lock : null;
    }

    private function job(): ?array
    {
        try {
            return Install::read($this->install->path('update.php'));
        } catch (\RuntimeException) {
            return null;
        }
    }

    private function save(array $job): void
    {
        Install::write($this->install->path('update.php'), $job);
    }

    private static function now(): string
    {
        return gmdate('Y-m-d\TH:i:s\Z');
    }
}
