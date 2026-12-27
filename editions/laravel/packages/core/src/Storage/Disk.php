<?php

namespace Socket\Core\Storage;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Uuid;

/**
 * The files themselves. Each is kept under a random name without an ending, outside the web
 * folder, so that the web server can neither show nor run it.
 */
final class Disk
{
    public function __construct(private Project $project) {}

    public function folder(string $name): string
    {
        $path = $this->project->path($name);
        if (! is_dir($path) && ! @mkdir($path, 0700, true) && ! is_dir($path)) {
            throw new Fail(500, 'internal', 'The folder for files cannot be written. Check its permissions.');
        }

        return $path;
    }

    public function path(string $version): string
    {
        $version = Uuid::normal($version) ?? throw new Fail(500, 'internal', 'Not a file version');

        return $this->project->path('files/'.substr($version, 0, 2).'/'.substr($version, 2, 2)."/{$version}");
    }

    public function temporary(): string
    {
        return tempnam($this->folder('tmp'), 'up') ?: throw new Fail(500, 'internal', 'The folder for files cannot be written. Check its permissions.');
    }

    /** Moves a finished upload to its place */
    public function keep(string $from, string $version): void
    {
        $to = $this->path($version);
        $this->folder('files/'.substr($version, 0, 2).'/'.substr($version, 2, 2));
        if (! @rename($from, $to) && ! (@copy($from, $to) && @unlink($from))) {
            throw new Fail(507, 'no_space', 'The file could not be saved on this server');
        }
        @chmod($to, 0600);
    }

    public function copy(string $from, string $to): void
    {
        $temporary = $this->temporary();
        if (! @copy($this->path($from), $temporary)) {
            @unlink($temporary);
            throw new Fail(500, 'internal', 'The file could not be copied');
        }
        $this->keep($temporary, $to);
    }

    /** Removes files once the rows that named them are really gone */
    public function remove(array $versions): void
    {
        $this->project->db->afterCommit(function () use ($versions) {
            foreach ($versions as $version) {
                @unlink($this->path($version));
            }
        });
    }

    /** Copies a stream into a new temporary file. @return array{0:string,1:int} its path and size */
    public function receive($input, int $most): array
    {
        $path = $this->temporary();
        $output = fopen($path, 'wb');
        $size = 0;
        while (! feof($input)) {
            $part = fread($input, 262_144);
            if ($part === false || $part === '') {
                break;
            }
            $size += strlen($part);
            if ($size > $most) {
                fclose($output);
                @unlink($path);
                throw new Fail(413, 'Payload too large', 'The object exceeded the maximum allowed size');
            }
            if (fwrite($output, $part) !== strlen($part)) {
                fclose($output);
                @unlink($path);
                throw new Fail(507, 'no_space', 'There is no room left on this server');
            }
        }
        fclose($output);

        return [$path, $size];
    }

    /** Unfinished uploads older than a day */
    public function sweep(): void
    {
        foreach (glob($this->project->path('tmp').'/up*') ?: [] as $path) {
            if (@filemtime($path) < time() - 86_400) {
                @unlink($path);
            }
        }
    }
}
