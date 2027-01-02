<?php

namespace App\Socket;

use Socket\Core\Contract\Api;

/**
 * Which packages of this edition are out. The full edition is published in the same place, and the release that GitHub
 * calls the latest is one of its own. So the whole list is read, and only tags of this edition count.
 */
final class Releases
{
    public const PAGE = 'https://github.com/saaduddinsony/socket/releases';

    private const LIST = 'https://api.github.com/repos/saaduddinsony/socket/releases?per_page=100';

    /** A few times a day, and after a failure not sooner */
    private const EVERY = 8 * 3600;

    public function __construct(private Install $install) {}

    public static function enabled(): bool
    {
        $set = getenv('SOCKET_UPDATE_CHECK');

        return strtolower(trim((string) ($set !== false ? $set : ($_SERVER['SOCKET_UPDATE_CHECK'] ?? 'true')))) !== 'false';
    }

    private function file(): string
    {
        return $this->install->path('releases.php');
    }

    /** @return array{at?:int,error?:?string,found?:list<array>} what the last look brought */
    public function known(): array
    {
        try {
            return Install::read($this->file()) ?? [];
        } catch (\RuntimeException) {
            return [];
        }
    }

    public function due(): bool
    {
        return self::enabled() && Package::number() !== null && ($this->known()['at'] ?? 0) < time() - self::EVERY;
    }

    /** Asks GitHub. Nothing about this installation is sent. */
    public function look(): void
    {
        $known = $this->known();
        // One at a time, and somebody who presses again and again gets what was just found
        $lock = @fopen($this->install->path('releases.lock'), 'c');
        if (! self::enabled() || $lock === false || ! flock($lock, LOCK_EX | LOCK_NB) || ($known['at'] ?? 0) > time() - 10) {
            return;
        }
        // Before the question: a host that stops this program must not ask again with every page
        Install::write($this->file(), ['at' => time()] + $known);
        $answer = Fetch::get(self::LIST, ['accept' => 'application/vnd.github+json'], 20_000_000);
        $list = $answer['status'] === 200 ? json_decode($answer['body'], true) : null;
        $found = is_array($list) ? self::listed($list) : null;
        if ($found === null) {
            // Everybody on a shared host asks from one address, and GitHub counts them together. This list has no such limit.
            $feed = Fetch::get(self::PAGE.'.atom', [], 5_000_000);
            $found = $feed['status'] === 200 ? self::fed($feed['body']) : null;
        }
        Install::write($this->file(), $found !== null
            ? ['at' => time(), 'error' => null, 'found' => $found]
            : ['at' => time(), 'error' => $answer['status'] > 0 ? "GitHub answered {$answer['status']}. Try again later." : 'This host could not reach GitHub, where new versions are published. Some hosts let no program ask other servers. '.($answer['error'] ?? '')] + $known);
    }

    /** @return ?array{version:string,package:int} */
    private static function tag(mixed $tag): ?array
    {
        return is_string($tag) && preg_match('/^laravel-(\d{1,4}\.\d{1,4}\.\d{1,4})-(\d{1,6})$/D', $tag, $m) ? ['version' => $m[1], 'package' => (int) $m[2]] : null;
    }

    /** The two files of a package. Under any other name they are not touched. @return array{string,string} */
    public static function names(array $release): array
    {
        $zip = "socket-php-{$release['version']}-{$release['package']}.zip";

        return [$zip, "{$zip}.sha256"];
    }

    private static function listed(array $list): array
    {
        $found = [];
        foreach ($list as $one) {
            $release = is_array($one) && ($one['draft'] ?? false) === false ? self::tag($one['tag_name'] ?? null) : null;
            if ($release === null) {
                continue;
            }
            $files = [];
            foreach (is_array($one['assets'] ?? null) ? $one['assets'] : [] as $asset) {
                if (is_string($asset['name'] ?? null) && ($asset['state'] ?? '') === 'uploaded') {
                    $files[$asset['name']] = ['size' => (int) ($asset['size'] ?? 0), 'digest' => is_string($asset['digest'] ?? null) && preg_match('/^sha256:([0-9a-f]{64})$/D', $asset['digest'], $m) ? $m[1] : null];
                }
            }
            [$zip, $sum] = self::names($release);
            $found[] = $release + ['at' => is_string($one['published_at'] ?? null) ? $one['published_at'] : null, 'notes' => is_string($one['body'] ?? null) ? mb_substr($one['body'], 0, 60_000) : '',
                'whole' => isset($files[$zip], $files[$sum]), 'size' => $files[$zip]['size'] ?? null, 'digest' => $files[$zip]['digest'] ?? null];
        }

        return self::newest($found);
    }

    /** From the feed, which names no files */
    private static function fed(string $xml): ?array
    {
        if (! str_contains($xml, '<feed')) {
            return null;
        }
        $found = [];
        foreach (array_slice(explode('<entry>', $xml), 1) as $entry) {
            $release = preg_match('#<link rel="alternate"[^>]* href="'.preg_quote(self::PAGE, '#').'/tag/([^"/]+)"#', $entry, $m) ? self::tag($m[1]) : null;
            if ($release !== null) {
                $found[] = $release + ['at' => preg_match('#<updated>([0-9T:Z+-]+)</updated>#', $entry, $m) ? $m[1] : null, 'notes' => '', 'whole' => null, 'size' => null, 'digest' => null];
            }
        }

        return self::newest($found);
    }

    private static function newest(array $found): array
    {
        usort($found, fn ($a, $b) => $b['package'] <=> $a['package']);

        return array_slice($found, 0, 5);
    }

    /** The newest package that is not older than this one @return ?array */
    public function latest(): ?array
    {
        $number = (int) Package::number();
        foreach ($this->known()['found'] ?? [] as $release) {
            if ($release['package'] >= $number && version_compare($release['version'], Api::VERSION, '>=')) {
                return $release;
            }
        }

        return null;
    }

    public static function name(array $release): string
    {
        return "{$release['version']} (package {$release['package']})";
    }

    public static function page(array $release): string
    {
        return self::PAGE."/tag/laravel-{$release['version']}-{$release['package']}";
    }

    public static function address(array $release, string $file): string
    {
        return self::PAGE."/download/laravel-{$release['version']}-{$release['package']}/{$file}";
    }
}
