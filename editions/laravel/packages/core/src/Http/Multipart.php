<?php

namespace Socket\Core\Http;

use Socket\Core\Fail;

/** Reads a multipart form as it arrives, for the methods where PHP does not. Files go straight to disk. */
final class Multipart
{
    private const STEP = 65_536;

    /**
     * @param  resource  $input
     * @param  int  $most  the largest file, in bytes
     * @return array{fields:array<string,string>,files:list<array{path:string,type:string,name:string,size:int,error:int}>}
     */
    public static function read($input, string $boundary, string $directory, int $most): array
    {
        if ($boundary === '' || strlen($boundary) > 200) {
            throw new Fail(400, 'invalid_request', 'The form has no boundary');
        }
        $line = "\r\n--{$boundary}";
        $buffer = "\r\n";
        $more = function () use (&$buffer, $input): bool {
            $part = fread($input, self::STEP);
            if ($part === false || $part === '') {
                return false;
            }
            $buffer .= $part;

            return true;
        };
        $result = ['fields' => [], 'files' => []];
        // Whatever stands before the first boundary is not part of the form
        while (($at = strpos($buffer, $line)) === false) {
            if (! $more() || strlen($buffer) > self::STEP * 4) {
                throw new Fail(400, 'invalid_request', 'The form could not be read');
            }
        }
        $buffer = substr($buffer, $at + strlen($line));
        while (true) {
            while (strlen($buffer) < 2 && $more());
            if (str_starts_with($buffer, '--')) {
                return $result;
            }
            while (($at = strpos($buffer, "\r\n\r\n")) === false) {
                if (! $more() || strlen($buffer) > self::STEP * 4) {
                    throw new Fail(400, 'invalid_request', 'The form could not be read');
                }
            }
            $head = substr($buffer, 0, $at);
            $buffer = substr($buffer, $at + 4);
            $name = preg_match('/;\s*name="((?:[^"\\\\]|\\\\.)*)"/i', $head, $m) ? $m[1] : '';
            $file = preg_match('/;\s*filename="((?:[^"\\\\]|\\\\.)*)"/i', $head, $m) ? $m[1] : null;
            $type = preg_match('/^content-type:\s*([^\r\n]+)/im', $head, $m) ? trim($m[1]) : '';
            $path = $file === null ? null : tempnam($directory, 'up');
            $target = $path === null ? null : fopen($path, 'wb');
            $size = 0;
            $value = '';
            $write = function (string $part) use (&$size, &$value, $target, $path, $most) {
                $size += strlen($part);
                if ($target === null) {
                    $value .= $part;
                    if ($size > 1_048_576) {
                        throw new Fail(413, 'payload_too_large', 'A field of the form is too long');
                    }

                    return;
                }
                if ($size > $most) {
                    fclose($target);
                    @unlink($path);
                    throw new Fail(413, 'Payload too large', 'The object exceeded the maximum allowed size');
                }
                if (fwrite($target, $part) !== strlen($part)) {
                    throw new Fail(507, 'no_space', 'There is no room left on this server');
                }
            };
            while (($at = strpos($buffer, $line)) === false) {
                // The end of the buffer may hold the start of a boundary
                $safe = strlen($buffer) - strlen($line);
                if ($safe > 0) {
                    $write(substr($buffer, 0, $safe));
                    $buffer = substr($buffer, $safe);
                }
                if (! $more()) {
                    if ($path !== null) {
                        @unlink($path);
                    }
                    throw new Fail(400, 'invalid_request', 'The upload was cut off');
                }
            }
            $write(substr($buffer, 0, $at));
            $buffer = substr($buffer, $at + strlen($line));
            if ($target === null) {
                $result['fields'][$name] = $value;
            } else {
                fclose($target);
                $result['files'][] = ['path' => $path, 'type' => $type, 'name' => $file, 'size' => $size, 'error' => 0];
            }
        }
    }
}
