<?php

// Stands in for GitHub in the tests of the update button. PHP loads it ahead of the program, which then finds this
// class in the place of its own. The product itself has no switch for another address.

namespace App\Socket;

final class Fetch
{
    public static function may(string $url): bool
    {
        return true;
    }

    public static function get(string $url, array $headers = [], int $most = 1_000_000, int $milliseconds = 20_000, ?\Closure $into = null): array
    {
        $folder = getenv('SOCKET_TEST_RELEASES');
        $says = json_decode((string) file_get_contents("{$folder}/says.json"), true);
        file_put_contents("{$folder}/asked", $url.' '.($headers['range'] ?? '')."\n", FILE_APPEND);
        $file = match (true) {
            str_starts_with($url, 'https://api.github.com/') => "{$folder}/list.json",
            str_ends_with($url, '/releases.atom') => "{$folder}/feed.atom",
            default => "{$folder}/".basename($url),
        };
        $status = $says[basename($file)] ?? 200;
        if ($status !== 200) {
            return ['status' => $status, 'headers' => [], 'body' => '', 'error' => $status === 0 ? 'Could not resolve host' : null];
        }
        if (! is_file($file)) {
            return ['status' => 404, 'headers' => [], 'body' => 'Not Found', 'error' => null];
        }
        if ($into === null) {
            return ['status' => 200, 'headers' => [], 'body' => (string) file_get_contents($file, false, null, 0, $most), 'error' => null];
        }
        preg_match('/^bytes=(\d+)-(\d+)$/', $headers['range'], $m);
        $size = filesize($file);
        $part = (string) file_get_contents($file, false, null, (int) $m[1], (int) $m[2] - (int) $m[1] + 1);
        $broken = ($says['breaks'] ?? 0) > 0;
        if ($broken) {
            // The line breaks in the middle of this piece
            file_put_contents("{$folder}/says.json", json_encode(['breaks' => $says['breaks'] - 1] + $says));
            $part = substr($part, 0, intdiv(strlen($part), 3));
        }
        foreach (str_split($part, 65536) as $some) {
            $into($some);
        }
        usleep(($says['slow'] ?? 0) * 1000);

        return ['status' => $broken ? 0 : 206, 'headers' => ['content-range' => "bytes {$m[1]}-".((int) $m[1] + strlen($part) - 1)."/{$size}"], 'body' => '', 'error' => $broken ? 'transfer closed' : null];
    }
}
