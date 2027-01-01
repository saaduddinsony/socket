<?php

namespace Socket\Core\Storage;

use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Uuid;

/**
 * The files themselves. Each is kept under a random name without an ending, outside the web
 * folder, so that the web server can neither show nor run it.
 */
final class Disk
{
    private Away $away;

    public function __construct(private Project $project)
    {
        $this->away = new Away($project);
    }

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
        // Also before a move is over: this request may have read the settings of a moment ago
        $this->away->isKnown() && $this->away->later();
    }

    /** @return string the place that the copy is in */
    public function copy(string $from, string $to): string
    {
        $temporary = $this->temporary();
        if (! @copy($this->path($from), $temporary)) {
            @unlink($temporary);
            if (! $this->away->isKnown() || ! $this->away->bucket()->copy("files/{$from}", "files/{$to}")) {
                throw new Fail(500, 'internal', 'The file could not be copied');
            }

            return 's3';
        }
        $this->keep($temporary, $to);

        return 'disk';
    }

    /**
     * A file, to be sent to a visitor. The row says where it should be, and the other place is looked at too, because
     * files move while the app goes on.
     *
     * @param  int  $size  what the row says
     * @return ?array{0:int,1:\Closure(int,int):void} its size, and what prints a part of it
     */
    public function open(string $version, int $size): ?array
    {
        $path = $this->path($version);
        if (! $this->away->isKnown()) {
            return is_file($path) ? [(int) filesize($path), Sending::disk($path)] : null;
        }
        $file = @fopen($path, 'rb');

        return $file !== false ? [(int) fstat($file)['size'], Sending::file($file)] : [$size, fn (int $start, int $length) => $this->pass($version, $start, $length)];
    }

    private function pass(string $version, int $start, int $length): void
    {
        $sent = 0;
        $gone = new \RuntimeException('The visitor left');
        try {
            $there = $this->away->bucket()->read("files/{$version}", function (string $piece) use (&$sent, $gone) {
                if (Reply::isInVain()) {
                    throw $gone;
                }
                $sent += strlen($piece);
                echo $piece;
                flush();
            }, $start, $length);
            $why = $there ? null : 'A file is missing in the S3 bucket';
        } catch (\Throwable $error) {
            if ($error === $gone) {
                return;
            }
            $why = $error->getMessage();
        }
        if ($why !== null || $sent !== $length) {
            $this->project->host?->log('storage', 'error', $why ?? 'The S3 bucket gave less of a file than it should', ['version' => $version]);
            if ($sent === 0 && ! headers_sent()) {
                // Nothing went out yet, so the visitor can still be told
                $why === 'A file is missing in the S3 bucket' ? header('HTTP/1.1 404 Not Found', true, 404) : header('HTTP/1.1 502 Bad Gateway', true, 502);
                array_map(header_remove(...), ['content-length', 'content-range', 'etag', 'cache-control', 'last-modified']);
                header('cache-control: no-store');
            }
        }
    }

    /** A path to read a file at. @return ?array{0:string,1:bool} and whether the caller removes it afterwards */
    public function local(string $version): ?array
    {
        if (is_file($this->path($version))) {
            return [$this->path($version), false];
        }
        $path = $this->away->isKnown() ? $this->away->fetch($version) : null;

        return $path === null ? null : [$path, true];
    }

    /** Takes back a file whose row was not written */
    public function undo(string $version): void
    {
        @unlink($this->path($version));
        if ($this->away->isKnown()) {
            $this->away->leave([$version]);
            $this->away->later();
        }
    }

    /** Removes files once the rows that named them are really gone */
    public function remove(array $versions): void
    {
        if ($this->away->isKnown() && $versions !== []) {
            $this->away->leave($versions);
            $this->away->later();
        }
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
