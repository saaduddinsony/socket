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
        $here = new self($root, $web, self::folder($root, $web));
        foreach (['laravel/logs', 'laravel/framework/views', 'laravel/framework/cache', 'projects', 'sessions'] as $name) {
            if (! is_dir("{$here->data}/{$name}")) {
                @mkdir("{$here->data}/{$name}", 0700, true);
            }
        }
        if (! is_file("{$here->data}/.htaccess")) {
            @file_put_contents("{$here->data}/.htaccess", "Require all denied\n");
            @file_put_contents("{$here->data}/index.html", '');
        }
        // Laravel's own lists are kept there too: the program's folder may be read-only
        foreach (['SERVICES', 'PACKAGES', 'CONFIG', 'ROUTES', 'EVENTS'] as $name) {
            $_ENV["APP_{$name}_CACHE"] = $_SERVER["APP_{$name}_CACHE"] = "{$here->data}/laravel/framework/cache/".strtolower($name).'-'.\Socket\Core\Contract\Api::VERSION.'.php';
        }

        return self::$here = $here;
    }

    public static function here(): self
    {
        return self::$here ?? self::boot(dirname(__DIR__, 2), dirname(__DIR__, 2).'/public');
    }

    /** The same program finds the same folder again, whatever was uploaded over it */
    private static function folder(string $root, string $web): string
    {
        $set = getenv('SOCKET_DATA') ?: ($_SERVER['SOCKET_DATA'] ?? '');
        if ($set !== '') {
            return rtrim($set, '/');
        }
        $name = '.socket-'.substr(hash('sha256', $web), 0, 12);
        $choices = [];
        // Outside every folder that the web server shows, if the host lets us write there. The home
        // folder comes first: the folder above a second website can belong to the first one.
        $home = function_exists('posix_getpwuid') ? (string) (@posix_getpwuid(posix_geteuid())['dir'] ?? '') : (string) getenv('HOME');
        $home = $home !== '' && $home !== '/' ? (@realpath($home) ?: '') : '';
        if ($home !== '' && str_starts_with($web, $home.'/') && $home !== realpath($_SERVER['DOCUMENT_ROOT'] ?? '')) {
            $choices[] = "{$home}/{$name}";
        }
        $top = realpath($_SERVER['DOCUMENT_ROOT'] ?? '') ?: '';
        $above = $top !== '' && str_starts_with($web.'/', $top.'/') ? dirname($top) : null;
        if ($above !== null && $above !== '/' && $above !== '.') {
            $choices[] = "{$above}/{$name}";
        }
        $note = "{$root}/data-folder.php";
        if (is_file($note) && preg_match('/^<\?php exit; \/\/ (.+)$/', trim((string) @file_get_contents($note)), $m) && is_dir($m[1])) {
            return $m[1];
        }
        $choices[] = dirname($root) === $web || $root === $web ? "{$web}/data" : "{$root}/storage/data";
        foreach ($choices as $choice) {
            if (is_file("{$choice}/config.php")) {
                return $choice;
            }
        }
        foreach ($choices as $choice) {
            if (is_dir($choice) ? is_writable($choice) : @mkdir($choice, 0700)) {
                @file_put_contents($note, "<?php exit; // {$choice}\n");

                return $choice;
            }
        }
        throw new RuntimeException('Socket cannot write anywhere. Make the folder it lies in writable (755) for your account.');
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
