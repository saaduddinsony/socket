<?php

namespace Socket\Core\Support;

use Socket\Core\Project;

/** The core's own texts: tables, rules and small programs. In a package they lie behind a line that ends PHP, as no web server shows those. */
final class Resource
{
    public const CLOSED = "<?php exit; __halt_compiler(); ?>\n";

    private const FOLDER = __DIR__.'/../../resources/';

    public static function text(string $name): string
    {
        $text = @file_get_contents(self::FOLDER.$name.'.php');
        if ($text !== false) {
            return substr($text, strlen(self::CLOSED));
        }

        return (string) file_get_contents(self::FOLDER.$name);
    }

    /** A file that another program can read */
    public static function file(Project $project, string $name): string
    {
        if (is_file(self::FOLDER.$name)) {
            return self::FOLDER.$name;
        }
        $text = self::text($name);
        $path = $project->path('cache/'.substr(hash('sha256', $text), 0, 12)."-{$name}");
        if (! is_file($path)) {
            @mkdir(dirname($path), 0700, true);
            file_put_contents("{$path}.".getmypid(), $text);
            rename("{$path}.".getmypid(), $path);
        }

        return $path;
    }
}
