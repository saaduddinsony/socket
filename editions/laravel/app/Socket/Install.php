<?php

namespace App\Socket;

use RuntimeException;

/**
 * Where this copy of Socket keeps what belongs to its owner: the settings, the uploaded files and
 * the logs. All of it lies in one folder outside the program, so that a new version can be put
 * over an old one and nothing is lost.
 */
final class Install
{
    private static ?self $here = null;

    private ?array $config = null;

    private function __construct(public readonly string $root, public readonly string $web, public readonly string $data) {}

    public static function boot(string $root, string $web): self
    {
        // A host may forbid even a look outside the website, which PHP then warns about
        set_error_handler(static fn () => true);
        try {
            $here = new self($root, $web, self::folder($root, $web));
        } finally {
            restore_error_handler();
        }
        foreach (['laravel/logs', 'projects', 'sessions'] as $name) {
            if (! is_dir("{$here->data}/{$name}") && ! @mkdir("{$here->data}/{$name}", 0700, true) && ! is_dir("{$here->data}/{$name}")) {
                throw new NotWritable('Socket cannot make a folder in '.self::shown($here->data));
            }
        }
        if (! is_file("{$here->data}/.htaccess")) {
            @file_put_contents("{$here->data}/.htaccess", "Require all denied\n");
            @file_put_contents("{$here->data}/index.html", '');
        }
        Needless::afterUpdate($root);
        if (is_dir("{$here->data}/laravel/framework")) {
            self::tidy("{$here->data}/laravel");
        }
        // Lists that somebody has Laravel keep would lie with the data: the program's folder may be read-only
        foreach (['SERVICES', 'PACKAGES', 'CONFIG', 'ROUTES', 'EVENTS'] as $name) {
            $_ENV["APP_{$name}_CACHE"] = $_SERVER["APP_{$name}_CACHE"] = "{$here->data}/laravel/kept/".strtolower($name).'-'.\Socket\Core\Contract\Api::VERSION.'.php';
        }

        return self::$here = $here;
    }

    /** What earlier versions left behind: logs as plain text, and files of Laravel's that are no longer made */
    private static function tidy(string $folder): void
    {
        foreach (['logs/*.log', 'framework/views/*', 'framework/cache/*'] as $which) {
            foreach (glob("{$folder}/{$which}") ?: [] as $file) {
                if (is_file($file)) {
                    @unlink($file);
                }
            }
        }
        if ((glob("{$folder}/logs/*.log") ?: []) === []) {
            foreach (['framework/views', 'framework/cache', 'framework'] as $empty) {
                @rmdir("{$folder}/{$empty}");
            }
        }
    }

    public static function here(): self
    {
        return self::$here ?? self::boot(dirname(__DIR__, 2), dirname(__DIR__, 2).'/public');
    }

    /**
     * The same program finds the same folder again, whatever was uploaded over it. Part of the name
     * is random, so that nobody can ask a web server for something in it.
     */
    private static function folder(string $root, string $web): string
    {
        $set = getenv('SOCKET_DATA') ?: ($_SERVER['SOCKET_DATA'] ?? '');
        if ($set !== '') {
            return rtrim($set, '/');
        }
        $name = '.socket-'.substr(hash('sha256', $web), 0, 12);
        $places = [];
        // Outside every folder that the web server shows, if the host lets us write there. The home
        // folder comes first: the folder above a second website can belong to the first one.
        $home = function_exists('posix_getpwuid') ? (string) (@posix_getpwuid(posix_geteuid())['dir'] ?? '') : (string) getenv('HOME');
        $home = $home !== '' && $home !== '/' ? (@realpath($home) ?: '') : '';
        if ($home !== '' && str_starts_with($web, $home.'/') && $home !== realpath($_SERVER['DOCUMENT_ROOT'] ?? '')) {
            $places[] = [$home, $name];
        }
        $top = realpath($_SERVER['DOCUMENT_ROOT'] ?? '') ?: '';
        $above = $top !== '' && str_starts_with($web.'/', $top.'/') ? dirname($top) : null;
        if ($above !== null && $above !== '/' && $above !== '.' && $above !== $home) {
            $places[] = [$above, $name];
        }
        $places[] = dirname($root) === $web || $root === $web ? [$web, 'data'] : ["{$root}/storage", 'data'];

        [$noted, $installed] = self::noted($root);
        if ($noted !== null && preg_match('/-[0-9a-f]{20}$/', $noted) && is_dir($noted) && $installed === is_file("{$noted}/config.php")) {
            return $noted;
        }
        // The first visitors can come at once: one of them chooses the folder, and the others find it chosen
        $lock = @fopen("{$root}/bootstrap/app.php", 'r');
        if ($lock !== false) {
            flock($lock, LOCK_EX);
            clearstatcache();
        }
        try {
            return self::choose($root, $name, $home, $places);
        } finally {
            if ($lock !== false) {
                flock($lock, LOCK_UN);
                fclose($lock);
            }
        }
    }

    /** @param list<array{string,string}> $places */
    private static function choose(string $root, string $name, string $home, array $places): string
    {
        [$noted, $installed] = self::noted($root);
        $found = $noted !== null && is_dir($noted) && (! $installed || is_file("{$noted}/config.php")) ? $noted : self::find($places, $noted);
        if ($found !== null) {
            // An earlier version gave it a name that can be guessed
            if (in_array(basename($found), ['data', $name], true) && dirname($found) !== $home && dirname($found) !== "{$root}/storage") {
                $better = "{$found}-".bin2hex(random_bytes(10));
                clearstatcache();
                if (@rename($found, $better)) {
                    $found = $better;
                } elseif (! is_dir($found)) {
                    // Another request was quicker
                    $found = self::find($places, null) ?? $found;
                }
            }
            if ($found !== $noted || ($installed !== is_file("{$found}/config.php"))) {
                self::note($root, $found);
            }

            return $found;
        }
        if ($installed) {
            // Never begin anew over an install that is only out of sight
            throw new NotWritable('Socket\'s own folder, '.self::shown((string) $noted).', is gone or cannot be read. It holds the settings and files. Put it back where it was, or give your account the right to read it. To begin anew without it, delete the file system/data-folder.php');
        }
        foreach ($places as [$place, $start]) {
            $begun = array_values(array_filter(glob("{$place}/{$start}-*", GLOB_ONLYDIR) ?: [], fn ($folder) => preg_match('/-[0-9a-f]{20}$/', $folder) && is_writable($folder)))[0] ?? null;
            $folder = $place === "{$root}/storage" ? "{$place}/{$start}" : $begun ?? "{$place}/{$start}-".bin2hex(random_bytes(10));
            if (is_dir($folder) ? is_writable($folder) : (is_writable($place) || $place === "{$root}/storage") && @mkdir($folder, 0700, true)) {
                self::note($root, $folder);

                // Where a host has no locks, two first requests at once still settle on one folder
                return self::noted($root)[0] ?? $folder;
            }
        }
        throw new NotWritable('Socket cannot write into the folder that it lies in');
    }

    /** @param list<array{string,string}> $places */
    private static function find(array $places, ?string $noted): ?string
    {
        $found = [];
        foreach ($places as [$place, $start]) {
            $same = $noted !== null ? "{$place}/".basename($noted) : null;
            foreach (array_filter(["{$place}/{$start}", $same, ...(glob("{$place}/{$start}-*", GLOB_ONLYDIR) ?: [])]) as $folder) {
                if (is_file("{$folder}/config.php")) {
                    $found[$folder] ??= (int) @filemtime("{$folder}/config.php");
                }
            }
            if ($found !== []) {
                arsort($found);

                return (string) array_key_first($found);
            }
        }

        return null;
    }

    /** @return array{?string,bool} the folder that this program used last, and whether Socket was installed there */
    private static function noted(string $root): array
    {
        $text = (string) @file_get_contents("{$root}/data-folder.php");

        return preg_match('/^<\?php exit; \/\/ (.+)$/m', $text, $m) ? [trim($m[1]), str_contains($text, "\n// installed")] : [null, false];
    }

    private static function note(string $root, string $folder): void
    {
        $text = "<?php exit; // {$folder}\n".(is_file("{$folder}/config.php") ? "// installed\n" : '');
        $temporary = "{$root}/data-folder.".bin2hex(random_bytes(4)).'.php';
        if (@file_put_contents($temporary, $text) !== strlen($text) || ! @rename($temporary, "{$root}/data-folder.php")) {
            @unlink($temporary);
        }
    }

    /** Remembers beside the program that Socket is installed, or that it is not after all */
    public function remember(): void
    {
        clearstatcache();
        if (self::noted($this->root)[0] === $this->data) {
            self::note($this->root, $this->data);
        }
    }

    /** A folder's name as anybody may read it: without the part that nobody can guess */
    public static function shown(string $folder): string
    {
        $name = preg_replace('/-[0-9a-f]{20}$/', '-…', basename($folder));

        return str_starts_with($name, '.socket-') ? '.socket-…' : $name;
    }

    /** Tries what an install needs. @return ?string what is wrong */
    public function trouble(): ?string
    {
        foreach (['', 'projects', 'sessions', 'laravel/logs'] as $inside) {
            $file = $this->path(($inside === '' ? '' : "{$inside}/").'try-'.bin2hex(random_bytes(4)));
            $size = $inside === '' ? 1 << 20 : 1 << 12;
            $written = @file_put_contents($file, str_repeat('.', $size));
            clearstatcache();
            $kept = $written === $size && @filesize($file) === $size;
            @unlink($file);
            if (! $kept) {
                return 'Socket cannot write into the folder '.self::shown($this->data).($inside === '' ? '' : "/{$inside}").(! is_writable(dirname($file)) ? '. In File Manager, give your account the right to write there (permission 755).' : '. The disk space of your account is used up: make some room and load this page again.');
            }
        }

        return null;
    }

    public function path(string $inside = ''): string
    {
        return $this->data.($inside === '' ? '' : "/{$inside}");
    }

    /** Whether the data folder is one a web server could show, if it does not read .htaccess */
    public function dataIsBelowWeb(): bool
    {
        return str_starts_with($this->data.'/', $this->web.'/');
    }

    // ------------------------------------------------------------------ settings

    public function done(): bool
    {
        return is_file($this->path('config.php'));
    }

    public function config(): array
    {
        return $this->config ??= self::read($this->path('config.php')) ?? throw new RuntimeException('Socket is not installed yet');
    }

    /** Reads the settings again. A program that keeps running learns of new projects this way. */
    public function reread(): void
    {
        $this->config = null;
    }

    public function get(string $name, mixed $default = null): mixed
    {
        return $this->config()[$name] ?? $default;
    }

    /** Changes the settings. Two requests that do so at once do not undo each other. @param callable(array):array $change */
    public function change(callable $change): void
    {
        $lock = fopen($this->path('config.lock'), 'c');
        flock($lock, LOCK_EX);
        try {
            $this->config = $change(self::read($this->path('config.php')) ?? []);
            self::write($this->path('config.php'), $this->config);
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    /** Settings are JSON behind a line that ends the program, so that no web server ever shows them */
    public static function read(string $path): ?array
    {
        $text = @file_get_contents($path);
        if ($text === false) {
            return null;
        }
        $value = json_decode((string) substr($text, (int) strpos($text, "\n") + 1), true);

        return is_array($value) ? $value : throw new RuntimeException('The settings file '.basename($path).' is damaged');
    }

    public static function write(string $path, array $value): void
    {
        $temporary = $path.'.'.bin2hex(random_bytes(4));
        $text = "<?php exit; ?>\n".json_encode($value, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        if (@file_put_contents($temporary, $text) !== strlen($text) || ! @chmod($temporary, 0600) || ! @rename($temporary, $path)) {
            @unlink($temporary);
            throw new RuntimeException('The settings could not be saved. Is there room left on the disk?');
        }
    }
}
