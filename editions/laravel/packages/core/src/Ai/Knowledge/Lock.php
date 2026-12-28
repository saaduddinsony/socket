<?php

namespace Socket\Core\Ai\Knowledge;

/**
 * Opens a PDF that anybody may read but that carries restrictions, as statements and forms often do: its password for
 * reading is an empty one. A PDF with a real password stays closed.
 */
final class Lock
{
    private const PAD = "\x28\xBF\x4E\x5E\x4E\x75\x8A\x41\x64\x00\x4E\x56\xFF\xFA\x01\x08\x2E\x2E\x00\xB6\xD0\x68\x3E\x80\x2F\x0C\xA9\xFE\x64\x53\x69\x7A";

    private function __construct(private string $key, private string $how) {}

    /** @param array<string,mixed> $about what the file says about its lock, with everything looked up */
    public static function open(array $about, string $id): ?self
    {
        $text = fn (string $name) => ($about[$name] ?? null) instanceof Text ? $about[$name]->bytes : '';
        // Only what is of the kind that belongs there. A damaged file holds anything anywhere.
        $about = array_filter($about, fn ($one) => is_scalar($one) || is_array($one) || $one instanceof Text);
        $plain = fn (string $name, mixed $else) => is_scalar($about[$name] ?? null) ? $about[$name] : $else;
        $version = (int) $plain('V', 0);
        $round = (int) $plain('R', 0);
        if (($about['Filter'] ?? null) !== '/Standard' || ! in_array($version, [1, 2, 4, 5], true)) {
            return null;
        }
        $how = 'rc4';
        if ($version >= 4) {
            $name = (string) $plain('StmF', '/Identity');
            $kind = $about['CF'][substr($name, 1)]['CFM'] ?? '';
            $how = ['/V2' => 'rc4', '/AESV2' => 'aes', '/AESV3' => 'aes'][is_string($kind) ? $kind : ''] ?? ($name === '/Identity' ? 'none' : null);
            if ($how === null) {
                return null;
            }
        }
        $user = $text('U');
        if ($version === 5) {
            if (strlen($user) < 48 || ! hash_equals(substr($user, 0, 32), self::hash($round, substr($user, 32, 8)))) {
                return null;
            }
            $key = openssl_decrypt(substr($text('UE'), 0, 32), 'aes-256-cbc', self::hash($round, substr($user, 40, 8)), OPENSSL_RAW_DATA | OPENSSL_ZERO_PADDING, str_repeat("\0", 16));

            return $key === false ? null : new self($key, 'whole');
        }
        $long = $round === 2 ? 5 : max(5, min(16, intdiv((int) $plain('Length', 40), 8)));
        $version === 4 && $long = 16;
        $key = md5(self::PAD.substr($text('O'), 0, 32).pack('V', ((int) $plain('P', 0)) & 0xFFFFFFFF).$id.($round >= 4 && ($about['EncryptMetadata'] ?? true) === false ? "\xFF\xFF\xFF\xFF" : ''), true);
        for ($turn = 0; $round >= 3 && $turn < 50; $turn++) {
            $key = md5(substr($key, 0, $long), true);
        }
        $key = substr($key, 0, $long);
        if ($round === 2) {
            $right = self::rc4($key, self::PAD) === substr($user, 0, 32);
        } else {
            $sum = md5(self::PAD.$id, true);
            for ($turn = 0; $turn < 20; $turn++) {
                $sum = self::rc4($key ^ str_repeat(chr($turn), $long), $sum);
            }
            $right = $sum === substr($user, 0, 16);
        }

        return $right ? new self($key, $how) : null;
    }

    public function read(string $data, int $number, int $generation): string
    {
        if ($this->how === 'none') {
            return $data;
        }
        $key = $this->key;
        if ($this->how !== 'whole') {
            $key = substr(md5($key.substr(pack('V', $number), 0, 3).substr(pack('V', $generation), 0, 2).($this->how === 'aes' ? 'sAlT' : ''), true), 0, min(16, strlen($key) + 5));
            if ($this->how === 'rc4') {
                return self::rc4($key, $data);
            }
        }
        $body = substr($data, 16, intdiv(strlen($data) - 16, 16) * 16);
        if (strlen($data) < 32) {
            return '';
        }
        $plain = (string) openssl_decrypt($body, strlen($key) === 32 ? 'aes-256-cbc' : 'aes-128-cbc', $key, OPENSSL_RAW_DATA | OPENSSL_ZERO_PADDING, substr($data, 0, 16));
        $pad = ord(substr($plain, -1) ?: "\0");

        return $pad >= 1 && $pad <= 16 ? substr($plain, 0, -$pad) : $plain;
    }

    private static function hash(int $round, string $salt): string
    {
        $key = hash('sha256', $salt, true);
        if ($round < 6) {
            return $key;
        }
        for ($turn = 0, $last = 0; $turn < 64 || $last > $turn - 32; $turn++) {
            $mixed = (string) openssl_encrypt(str_repeat($key, 64), 'aes-128-cbc', substr($key, 0, 16), OPENSSL_RAW_DATA | OPENSSL_ZERO_PADDING, substr($key, 16, 16));
            $sum = array_sum(array_map(ord(...), str_split(substr($mixed, 0, 16)))) % 3;
            $key = hash(['sha256', 'sha384', 'sha512'][$sum], $mixed, true);
            $last = ord(substr($mixed, -1));
        }

        return substr($key, 0, 32);
    }

    private static function rc4(string $key, string $data): string
    {
        $box = range(0, 255);
        $long = strlen($key);
        for ($at = $mix = 0; $at < 256; $at++) {
            $mix = ($mix + $box[$at] + ord($key[$at % $long])) & 255;
            [$box[$at], $box[$mix]] = [$box[$mix], $box[$at]];
        }
        $stream = '';
        for ($at = $one = $mix = 0, $size = strlen($data); $at < $size; $at++) {
            $one = ($one + 1) & 255;
            $first = $box[$one];
            $mix = ($mix + $first) & 255;
            $box[$one] = $second = $box[$mix];
            $box[$mix] = $first;
            $stream .= chr($box[($first + $second) & 255]);
        }

        return $data ^ $stream;
    }
}
