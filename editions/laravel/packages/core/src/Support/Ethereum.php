<?php

namespace Socket\Core\Support;

use Brick\Math\BigInteger;

/** Who signed a text with an Ethereum wallet. PHP and its extensions have neither the hash nor this kind of signature. */
final class Ethereum
{
    private const P = 'fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f';

    private const N = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';

    private const G = ['79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8'];

    /** (P + 1) / 4, which draws a square root */
    private const ROOT = '3fffffffffffffffffffffffffffffffffffffffffffffffffffffffbfffff0c';

    /** P - 2, which turns a number into one divided by it */
    private const INVERSE = 'fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2d';

    private const TURNS = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];

    public static function keccak(string $text): string
    {
        $text .= "\x01".str_repeat("\0", 135 - strlen($text) % 136);
        $text[-1] = $text[-1] | "\x80";
        $s = array_fill(0, 25, 0);
        foreach (str_split($text, 136) as $block) {
            foreach (array_values(unpack('P17', $block)) as $at => $word) {
                $s[$at] ^= $word;
            }
            $register = 1;
            for ($round = 0; $round < 24; $round++) {
                $c = $b = [];
                for ($x = 0; $x < 5; $x++) {
                    $c[$x] = $s[$x] ^ $s[$x + 5] ^ $s[$x + 10] ^ $s[$x + 15] ^ $s[$x + 20];
                }
                for ($x = 0; $x < 5; $x++) {
                    $d = $c[($x + 4) % 5] ^ self::turn($c[($x + 1) % 5], 1);
                    for ($y = 0; $y < 5; $y++) {
                        $b[$y + 5 * ((2 * $x + 3 * $y) % 5)] = self::turn($s[$x + 5 * $y] ^ $d, self::TURNS[$x][$y]);
                    }
                }
                for ($at = 0; $at < 25; $at++) {
                    $row = intdiv($at, 5) * 5;
                    $s[$at] = $b[$at] ^ (~$b[$row + ($at + 1) % 5] & $b[$row + ($at + 2) % 5]);
                }
                for ($bit = 0; $bit < 7; $bit++) {
                    $register & 1 && $s[0] ^= 1 << ((1 << $bit) - 1);
                    $register = ($register << 1) ^ ($register & 0x80 ? 0x171 : 0);
                }
            }
        }

        return pack('P4', $s[0], $s[1], $s[2], $s[3]);
    }

    private static function turn(int $word, int $by): int
    {
        return $by === 0 ? $word : ($word << $by) | (($word >> (64 - $by)) & ((1 << $by) - 1));
    }

    /** With the capital letters that guard against typing mistakes (EIP-55) */
    public static function address(string $hex): string
    {
        $hex = strtolower($hex);
        $hash = bin2hex(self::keccak($hex));
        for ($at = 0; $at < 40; $at++) {
            hexdec($hash[$at]) >= 8 && $hex[$at] = strtoupper($hex[$at]);
        }

        return "0x{$hex}";
    }

    /** @param string $signature 65 bytes @return ?string the address that signed the text the way wallets sign texts (EIP-191) */
    public static function signer(string $text, string $signature): ?string
    {
        if (strlen($signature) !== 65) {
            return null;
        }
        $last = ord($signature[64]);
        $last -= $last >= 27 ? 27 : 0;
        $n = BigInteger::fromBase(self::N, 16);
        [$r, $s] = array_map(fn ($part) => BigInteger::fromBase(bin2hex($part), 16), str_split(substr($signature, 0, 64), 32));
        if ($last > 1 || $r->isZero() || $s->isZero() || $r->isGreaterThanOrEqualTo($n) || $s->isGreaterThanOrEqualTo($n)) {
            return null;
        }
        // The point that the signer drew has r as its first number, and the last byte says which of two it is
        $x = self::limbs(bin2hex(substr($signature, 0, 32)));
        $square = self::times(self::times($x, $x), $x);
        $square[0] += 7;
        $y = self::power($square, self::ROOT);
        if (self::hex(self::times($y, $y)) !== self::hex($square)) {
            return null;
        }
        $y = (hexdec(self::hex($y)[63]) & 1) === $last ? $y : self::minus(self::limbs('0'), $y);
        $hash = BigInteger::fromBase(bin2hex(self::keccak("\x19Ethereum Signed Message:\n".strlen($text).$text)), 16);
        $back = $r->modInverse($n);
        $key = self::sum($n->minus($hash->mod($n))->multipliedBy($back)->mod($n), array_map(self::limbs(...), self::G), $s->multipliedBy($back)->mod($n), [$x, $y]);

        return $key === null ? null : '0x'.substr(bin2hex(self::keccak((string) hex2bin(implode('', $key)))), 24);
    }

    /** a times one point plus b times another, bit by bit for both at once. @return ?array{0:string,1:string} */
    private static function sum(BigInteger $a, array $one, BigInteger $b, array $two): ?array
    {
        $unit = self::limbs('1');
        [$one, $two] = [[...$one, $unit], [...$two, $unit]];
        $both = self::add($one, $two);
        [$a, $b] = [str_pad($a->toBase(2), 256, '0', STR_PAD_LEFT), str_pad($b->toBase(2), 256, '0', STR_PAD_LEFT)];
        $sum = null;
        for ($at = 0; $at < 256; $at++) {
            $sum = $sum === null ? null : self::twice($sum);
            $next = match ($a[$at].$b[$at]) {
                '10' => $one, '01' => $two, '11' => $both, default => null
            };
            $sum = $next === null ? $sum : self::add($sum, $next);
        }
        if ($sum === null) {
            return null;
        }
        $z = self::power($sum[2], self::INVERSE);
        $zz = self::times($z, $z);

        return [self::hex(self::times($sum[0], $zz)), self::hex(self::times(self::times($sum[1], $zz), $z))];
    }

    /** A point stands as x, y and z, so that nothing has to be divided before the end */
    private static function twice(array $one): array
    {
        [$x, $y, $z] = $one;
        $yy = self::times($y, $y);
        $s = self::few(self::times($x, $yy), 4);
        $m = self::few(self::times($x, $x), 3);
        $new = self::minus(self::times($m, $m), self::few($s, 2));

        return [$new, self::minus(self::times($m, self::minus($s, $new)), self::few(self::times($yy, $yy), 8)), self::few(self::times($y, $z), 2)];
    }

    private static function add(?array $one, ?array $two): ?array
    {
        if ($one === null || $two === null) {
            return $one ?? $two;
        }
        [[$x1, $y1, $z1], [$x2, $y2, $z2]] = [$one, $two];
        [$q1, $q2] = [self::times($z1, $z1), self::times($z2, $z2)];
        [$u1, $u2] = [self::times($x1, $q2), self::times($x2, $q1)];
        [$s1, $s2] = [self::times(self::times($y1, $q2), $z2), self::times(self::times($y2, $q1), $z1)];
        [$h, $r] = [self::minus($u2, $u1), self::minus($s2, $s1)];
        if (trim(self::hex($h), '0') === '') {
            return trim(self::hex($r), '0') === '' ? self::twice($one) : null;
        }
        $hh = self::times($h, $h);
        $hhh = self::times($hh, $h);
        $v = self::times($u1, $hh);
        $x = self::minus(self::minus(self::times($r, $r), $hhh), self::few($v, 2));

        return [$x, self::minus(self::times($r, self::minus($v, $x)), self::times($s1, $hhh)), self::times(self::times($h, $z1), $z2)];
    }

    // Numbers modulo 2^256 - 2^32 - 977, as ten parts of 26 bits. That is quick without any extension for large numbers.

    /** @return list<int> */
    private static function limbs(string $hex): array
    {
        $bits = str_pad(implode('', array_map(fn ($one) => str_pad(decbin((int) hexdec($one)), 4, '0', STR_PAD_LEFT), str_split($hex))), 260, '0', STR_PAD_LEFT);

        return array_reverse(array_map(fn ($part) => (int) bindec($part), str_split($bits, 26)));
    }

    /** @return string 64 letters, of the one number below the modulus */
    private static function hex(array $a): string
    {
        $a = self::carry(self::carry($a));
        $bits = implode('', array_map(fn ($part) => str_pad(decbin($part), 26, '0', STR_PAD_LEFT), array_reverse($a)));
        $hex = implode('', array_map(fn ($four) => dechex((int) bindec($four)), str_split(substr($bits, 4), 4)));

        // Between the modulus and 2^256 are only so few numbers that the difference is a small one
        return $hex < self::P ? $hex : str_pad(dechex((int) hexdec(substr($hex, -9)) - (int) hexdec(substr(self::P, -9))), 64, '0', STR_PAD_LEFT);
    }

    /** Brings every part back to 26 bits, and the whole below 2^256 or just above */
    private static function carry(array $a): array
    {
        $over = $a[9] >> 22;
        $a[9] &= 0x3FFFFF;
        $a[0] += $over * 0x3D1;
        $a[1] += $over << 6;
        for ($at = 0; $at < 9; $at++) {
            $a[$at + 1] += $a[$at] >> 26;
            $a[$at] &= 0x3FFFFFF;
        }

        return $a;
    }

    private static function few(array $a, int $times): array
    {
        return self::carry(array_map(fn ($part) => $part * $times, $a));
    }

    private static function minus(array $a, array $b): array
    {
        // 16 times the modulus on top, so that no part falls below nothing
        static $more = [0x3FFFC2F0, 0x3FFFFBF0, 0x3FFFFFF0, 0x3FFFFFF0, 0x3FFFFFF0, 0x3FFFFFF0, 0x3FFFFFF0, 0x3FFFFFF0, 0x3FFFFFF0, 0x3FFFFF0];
        for ($at = 0; $at < 10; $at++) {
            $a[$at] += $more[$at] - $b[$at];
        }

        return self::carry($a);
    }

    private static function times(array $a, array $b): array
    {
        $t = array_fill(0, 20, 0);
        foreach ($a as $i => $x) {
            foreach ($b as $j => $y) {
                $t[$i + $j] += $x * $y;
            }
        }
        for ($at = 0; $at < 19; $at++) {
            $t[$at + 1] += $t[$at] >> 26;
            $t[$at] &= 0x3FFFFFF;
        }
        // 2^260 is 2^36 + 15632 here
        $over = 0;
        $r = [];
        for ($at = 0; $at < 10; $at++) {
            $over += $t[$at] + $t[$at + 10] * 0x3D10 + ($at === 0 ? 0 : $t[$at + 9] << 10);
            $r[$at] = $over & 0x3FFFFFF;
            $over >>= 26;
        }
        $over += $t[19] << 10;
        $r[0] += $over * 0x3D10;
        $r[1] += $over << 10;

        return self::carry($r);
    }

    private static function power(array $a, string $by): array
    {
        $all = self::limbs('1');
        foreach (str_split($by) as $four) {
            foreach (str_split(str_pad(decbin((int) hexdec($four)), 4, '0', STR_PAD_LEFT)) as $bit) {
                $all = self::times($all, $all);
                $bit === '1' && $all = self::times($all, $a);
            }
        }

        return $all;
    }
}
