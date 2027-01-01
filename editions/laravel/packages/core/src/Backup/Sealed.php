<?php

namespace Socket\Core\Backup;

use Socket\Core\Fail;

/**
 * A stream that only the holder of a backup key can read, or change without being noticed: AES-256-GCM in records of
 * 1 MB, with a key of its own for every file. A record says which one it is and whether it is the last, so that none
 * can be left out, moved or taken from another file.
 */
final class Sealed
{
    private const RECORD = 1_048_576;

    private const MARK = "SBK1\n";

    public const PREFIX = 'sbk1_';

    public static function newKey(): string
    {
        return self::PREFIX.rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
    }

    private static function raw(string $key): string
    {
        $raw = str_starts_with($key, self::PREFIX) ? base64_decode(strtr(substr($key, strlen(self::PREFIX)), '-_', '+/'), true) : false;

        return $raw !== false && strlen($raw) === 32 ? $raw : throw new Fail(400, 'bad_key', 'This is not a backup key. It starts with '.self::PREFIX.' and has 48 letters and digits.');
    }

    /** A name for the key, which tells nothing about it */
    public static function id(string $key): string
    {
        return substr(hash('sha256', 'socket backup key id:'.self::raw($key)), 0, 12);
    }

    /** How large something is when it is sealed */
    public static function size(int $plain): int
    {
        return strlen(self::MARK) + 16 + $plain + 21 * max(1, intdiv($plain + self::RECORD - 1, self::RECORD));
    }

    private static function record(string $key, string $name, int $number, bool $last): array
    {
        return [$key, pack('NNN', $last ? 1 : 0, 0, $number), "{$name}\n{$number}\n".($last ? 'last' : 'more')];
    }

    /**
     * @param  \Closure():string  $next  the next piece, or '' at the end
     * @return \Closure():string the same, sealed
     */
    public static function close(string $key, string $name, \Closure $next): \Closure
    {
        $salt = random_bytes(16);
        $own = hash_hkdf('sha256', self::raw($key), 32, 'socket backup file', $salt);
        $left = '';
        $number = -1;
        $ended = false;

        return function () use ($next, $name, $salt, $own, &$left, &$number, &$ended): string {
            if ($number === -1) {
                $number = 0;

                return self::MARK.$salt;
            }
            if ($ended) {
                return '';
            }
            // One byte more than a record tells whether another follows
            for ($more = true; $more && strlen($left) <= self::RECORD;) {
                $piece = $next();
                $more = $piece !== '';
                $left .= $piece;
            }
            $ended = strlen($left) <= self::RECORD;
            $plain = substr($left, 0, self::RECORD);
            $left = substr($left, self::RECORD);
            [$own, $nonce, $about] = self::record($own, $name, $number++, $ended);
            $text = openssl_encrypt($plain, 'aes-256-gcm', $own, OPENSSL_RAW_DATA, $nonce, $tag, $about);

            return pack('CN', $ended ? 1 : 0, strlen($text)).$text.$tag;
        };
    }

    /**
     * @param  \Closure(string):void  $into  takes what was sealed
     * @return array{0:\Closure(string):void,1:\Closure():void} the first takes the sealed stream in pieces of any size, the second says that it ended
     */
    public static function open(string $key, string $name, \Closure $into): array
    {
        $raw = self::raw($key);
        $left = '';
        $own = null;
        $number = 0;
        $ended = false;
        $bad = fn () => new Fail(400, 'bad_backup', 'A file in the off-server storage is damaged, or was sealed with another backup key');
        $take = function (string $piece) use ($raw, $name, $into, $bad, &$left, &$own, &$number, &$ended) {
            $left .= $piece;
            if ($own === null) {
                $head = strlen(self::MARK) + 16;
                if (strlen($left) < $head) {
                    return;
                }
                if (! str_starts_with($left, self::MARK)) {
                    throw $bad();
                }
                $own = hash_hkdf('sha256', $raw, 32, 'socket backup file', substr($left, strlen(self::MARK), 16));
                $left = substr($left, $head);
            }
            while (strlen($left) >= 5) {
                ['last' => $last, 'size' => $size] = unpack('Clast/Nsize', $left);
                if ($ended || $last > 1 || $size > self::RECORD) {
                    throw $bad();
                }
                if (strlen($left) < 21 + $size) {
                    return;
                }
                [, $nonce, $about] = self::record($own, $name, $number++, $last === 1);
                $plain = openssl_decrypt(substr($left, 5, $size), 'aes-256-gcm', $own, OPENSSL_RAW_DATA, $nonce, substr($left, 5 + $size, 16), $about);
                if ($plain === false) {
                    throw $bad();
                }
                $left = substr($left, 21 + $size);
                $ended = $last === 1;
                $plain === '' || $into($plain);
            }
        };

        return [$take, function () use ($bad, &$left, &$ended) {
            if (! $ended || $left !== '') {
                throw $bad();
            }
        }];
    }

    public static function text(string $key, string $name, string $plain): string
    {
        $sent = false;
        $next = self::close($key, $name, function () use ($plain, &$sent) {
            $piece = $sent ? '' : $plain;
            $sent = true;

            return $piece;
        });
        for ($text = ''; ($piece = $next()) !== '';) {
            $text .= $piece;
        }

        return $text;
    }

    public static function plain(string $key, string $name, string $sealed): string
    {
        $text = '';
        [$take, $end] = self::open($key, $name, function (string $piece) use (&$text) {
            $text .= $piece;
        });
        $take($sealed);
        $end();

        return $text;
    }
}
