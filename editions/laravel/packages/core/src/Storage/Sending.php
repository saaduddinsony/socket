<?php

namespace Socket\Core\Storage;

use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;

/** The answer that carries a file: whole, in part, or not at all when the visitor has it already. */
final class Sending
{
    /** What a browser may open as it is. */
    private const PLAIN = '#^(image/(png|jpeg|gif|webp|avif|bmp)|video/|audio/|application/pdf|font/|text/(plain|csv))#';

    /** @param array<string,string> $headers with the type, the etag and when the file changed @param \Closure(int,int):void $print prints so many bytes from a place on */
    public static function reply(Request $request, int $size, array $headers, \Closure $print): Reply
    {
        $headers += ['accept-ranges' => 'bytes', 'x-content-type-options' => 'nosniff'];
        // The dashboard may have the same address as the files. A page or a drawing that somebody
        // uploaded opens without scripts and without the address's own rights.
        if (! preg_match(self::PLAIN, $headers['content-type'])) {
            $headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; frame-ancestors 'self'";
        }
        $etag = $headers['etag'] ?? '';
        if ($etag !== '' && in_array($etag, array_map(trim(...), explode(',', str_replace('W/', '', $request->header('if-none-match')))), true)) {
            return new Reply(304, '', $headers);
        }
        [$start, $end, $status] = [0, $size - 1, 200];
        if (preg_match('/^bytes=(\d*)-(\d*)$/', $request->header('range'), $m) && ($m[1] !== '' || $m[2] !== '') && $size > 0) {
            $start = $m[1] === '' ? max(0, $size - (int) $m[2]) : (int) $m[1];
            $end = $m[1] === '' || $m[2] === '' ? $size - 1 : min((int) $m[2], $size - 1);
            if ($start > $end) {
                throw new Fail(416, 'InvalidRange', 'The requested range is not satisfiable', headers: ['content-range' => "bytes */{$size}"]);
            }
            $status = 206;
            $headers['content-range'] = "bytes {$start}-{$end}/{$size}";
        }
        $length = max(0, $end - $start + 1);
        $headers['content-length'] = (string) $length;

        return new Reply($status, fn () => $length > 0 && $print($start, $length), $headers);
    }

    /** @return \Closure(int,int):void */
    public static function disk(string $path): \Closure
    {
        return fn (int $start, int $length) => self::file(fopen($path, 'rb'))($start, $length);
    }

    /** @param resource $file @return \Closure(int,int):void */
    public static function file($file): \Closure
    {
        return function (int $start, int $length) use ($file) {
            fseek($file, $start);
            for ($left = $length; $left > 0 && ! feof($file) && ! Reply::isInVain();) {
                $part = (string) fread($file, min(262_144, $left));
                $left -= strlen($part);
                echo $part;
                flush();
            }
            fclose($file);
        };
    }
}
