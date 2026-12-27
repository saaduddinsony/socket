<?php

namespace App\Socket;

use Socket\Core\Support\Resource;

/**
 * What a package can do without on a host. Many web servers show every file that is not PHP, so a
 * package holds next to nothing else: no lists of versions, no documents, and its own texts and the
 * licences behind a line that ends PHP.
 */
final class Needless
{
    private const NAMES = ['composer.json', 'composer.lock', 'package.json', 'LICENSE', 'NOTICE', 'bootstrap/cache/.gitignore'];

    // Read by name while Socket runs
    private const NEEDED = '#^vendor/symfony/(translation/Resources/data/parents\.json|error-handler/Resources/assets/)#';

    /** @return iterable<string,string> path below the program's folder => path, of other people's packages */
    private static function files(string $system): iterable
    {
        if (is_dir("{$system}/vendor")) {
            foreach (new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator("{$system}/vendor", \FilesystemIterator::SKIP_DOTS)) as $file) {
                if ($file->isFile() || $file->isLink()) {
                    yield substr($file->getPathname(), strlen($system) + 1) => $file->getPathname();
                }
            }
        }
    }

    /** Makes a folder with the program ready for a package */
    public static function pack(string $system): void
    {
        $licences = '';
        $found = iterator_to_array(self::files($system));
        ksort($found);
        foreach (['LICENSE', 'NOTICE'] as $name) {
            $found = [$name => "{$system}/{$name}"] + $found;
        }
        foreach ($found as $name => $path) {
            if (is_file($path) && preg_match('#(^|/)(LICEN[CS]E|COPYING|NOTICE)[^/]*$#i', $name)) {
                $licences .= "\n\n======== ".(str_starts_with($name, 'vendor/') ? dirname(substr($name, 7)) : 'Socket')."\n\n".file_get_contents($path);
            }
        }
        file_put_contents("{$system}/licences.php", Resource::CLOSED.ltrim($licences));
        foreach (glob("{$system}/packages/core/resources/*") as $path) {
            if (! str_ends_with($path, '.php')) {
                file_put_contents("{$path}.php", Resource::CLOSED.file_get_contents($path));
            }
        }
        $program = (string) file_get_contents("{$system}/artisan");
        file_put_contents("{$system}/artisan.php", preg_replace('/^#!.*\n<\?php\n/', "<?php\n\nPHP_SAPI === 'cli' || exit;\n", $program));
        file_put_contents("{$system}/artisan", "<?php require __DIR__.'/artisan.php';\n");
        // Every command of the program looks into this folder, and fails where it is missing
        @mkdir("{$system}/vendor/symfony/console/Resources", 0755, true);
        file_put_contents("{$system}/vendor/symfony/console/Resources/index.php", "<?php\n");
        self::clear($system);
    }

    /** Takes away what an older package left when this one was put over it */
    public static function afterUpdate(string $system): void
    {
        // Only in a package, and once: this file is there again after an older one was put over it
        if (is_file("{$system}/composer.json") && is_file("{$system}/package.php") && @unlink("{$system}/composer.json")) {
            self::clear($system);
        }
    }

    private static function clear(string $system): void
    {
        foreach (self::NAMES as $name) {
            @unlink("{$system}/{$name}");
        }
        foreach (glob("{$system}/packages/core/resources/*.php") ?: [] as $path) {
            @unlink(substr($path, 0, -4));
        }
        foreach (iterator_to_array(self::files($system)) as $name => $path) {
            if (str_starts_with($name, 'vendor/bin/') || (! str_ends_with($name, '.php') && ! preg_match(self::NEEDED, $name))) {
                @unlink($path);
            }
        }
    }
}
