<?php

namespace Socket\Core\Support;

/** Draws a QR code (byte mode, error correction M, versions 1 to 15) as an SVG picture. */
final class Qr
{
    /** Error correction words per block, and blocks as [count, data words] */
    private const BLOCKS = [
        1 => [10, [[1, 16]]], 2 => [16, [[1, 28]]], 3 => [26, [[1, 44]]], 4 => [18, [[2, 32]]], 5 => [24, [[2, 43]]], 6 => [16, [[4, 27]]], 7 => [18, [[4, 31]]],
        8 => [22, [[2, 38], [2, 39]]], 9 => [22, [[3, 36], [2, 37]]], 10 => [26, [[4, 43], [1, 44]]], 11 => [30, [[1, 50], [4, 51]]], 12 => [22, [[6, 36], [2, 37]]],
        13 => [22, [[8, 37], [1, 38]]], 14 => [24, [[4, 40], [5, 41]]], 15 => [24, [[5, 41], [5, 42]]],
    ];

    private const CENTRES = [
        1 => [], 2 => [6, 18], 3 => [6, 22], 4 => [6, 26], 5 => [6, 30], 6 => [6, 34], 7 => [6, 22, 38], 8 => [6, 24, 42], 9 => [6, 26, 46], 10 => [6, 28, 50],
        11 => [6, 30, 54], 12 => [6, 32, 58], 13 => [6, 34, 62], 14 => [6, 26, 46, 66], 15 => [6, 26, 48, 70],
    ];

    /** @var array<int,array<int,int>> */
    private array $cells = [];

    /** @var array<int,array<int,bool>> cells that belong to the pattern and not to the data */
    private array $fixed = [];

    private int $size;

    private function __construct(private int $version)
    {
        $this->size = 17 + 4 * $version;
    }

    public static function svg(string $text): string
    {
        $rows = self::matrix($text);
        $size = count($rows) + 8;
        $path = '';
        foreach ($rows as $y => $row) {
            foreach ($row as $x => $dark) {
                if ($dark) {
                    $path .= 'M'.($x + 4).' '.($y + 4).'h1v1h-1z';
                }
            }
        }

        return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {$size} {$size}\" width=\"200\" height=\"200\" shape-rendering=\"crispEdges\"><rect width=\"{$size}\" height=\"{$size}\" fill=\"#fff\"/><path d=\"{$path}\" fill=\"#000\"/></svg>";
    }

    /** @return list<list<bool>> */
    public static function matrix(string $text): array
    {
        foreach (self::BLOCKS as $version => [$check, $groups]) {
            $room = array_sum(array_map(fn ($group) => $group[0] * $group[1], $groups));
            if (strlen($text) + ($version < 10 ? 2 : 3) <= $room) {
                $code = new self($version);
                $code->patterns();
                $words = $code->words($text, $room, $check, $groups);
                $best = null;
                $least = PHP_INT_MAX;
                for ($mask = 0; $mask < 8; $mask++) {
                    $try = clone $code;
                    $try->place($words, $mask);
                    $score = $try->score();
                    if ($score < $least) {
                        $least = $score;
                        $best = $try;
                    }
                }

                return array_map(fn ($row) => array_map(fn ($cell) => $cell === 1, $row), $best->cells);
            }
        }
        throw new \LengthException('Too long for a QR code');
    }

    private function set(int $x, int $y, int $dark): void
    {
        $this->cells[$y][$x] = $dark;
        $this->fixed[$y][$x] = true;
    }

    private function patterns(): void
    {
        $n = $this->size;
        $this->cells = array_fill(0, $n, array_fill(0, $n, 0));
        $this->fixed = array_fill(0, $n, array_fill(0, $n, false));
        for ($i = 0; $i < $n; $i++) {
            $this->set(6, $i, 1 - $i % 2);
            $this->set($i, 6, 1 - $i % 2);
        }
        foreach ([[3, 3], [$n - 4, 3], [3, $n - 4]] as [$cx, $cy]) {
            for ($dy = -4; $dy <= 4; $dy++) {
                for ($dx = -4; $dx <= 4; $dx++) {
                    $x = $cx + $dx;
                    $y = $cy + $dy;
                    if ($x >= 0 && $y >= 0 && $x < $n && $y < $n) {
                        $ring = max(abs($dx), abs($dy));
                        $this->set($x, $y, $ring === 2 || $ring === 4 ? 0 : 1);
                    }
                }
            }
        }
        $centres = self::CENTRES[$this->version];
        $last = count($centres) - 1;
        foreach ($centres as $i => $cx) {
            foreach ($centres as $j => $cy) {
                if (($i === 0 && $j === 0) || ($i === 0 && $j === $last) || ($i === $last && $j === 0)) {
                    continue;
                }
                for ($dy = -2; $dy <= 2; $dy++) {
                    for ($dx = -2; $dx <= 2; $dx++) {
                        $this->set($cx + $dx, $cy + $dy, max(abs($dx), abs($dy)) === 1 ? 0 : 1);
                    }
                }
            }
        }
        $this->format(0);
        if ($this->version >= 7) {
            $rest = $this->version;
            for ($i = 0; $i < 12; $i++) {
                $rest = ($rest << 1) ^ (($rest >> 11) * 0x1F25);
            }
            $bits = $this->version << 12 | $rest;
            for ($i = 0; $i < 18; $i++) {
                $dark = ($bits >> $i) & 1;
                $this->set($n - 11 + $i % 3, intdiv($i, 3), $dark);
                $this->set(intdiv($i, 3), $n - 11 + $i % 3, $dark);
            }
        }
    }

    private function format(int $mask): void
    {
        $n = $this->size;
        $rest = $mask; // level M is 00
        for ($i = 0; $i < 10; $i++) {
            $rest = ($rest << 1) ^ (($rest >> 9) * 0x537);
        }
        $bits = ($mask << 10 | $rest) ^ 0x5412;
        $bit = fn (int $i) => ($bits >> $i) & 1;
        for ($i = 0; $i <= 5; $i++) {
            $this->set(8, $i, $bit($i));
        }
        $this->set(8, 7, $bit(6));
        $this->set(8, 8, $bit(7));
        $this->set(7, 8, $bit(8));
        for ($i = 9; $i < 15; $i++) {
            $this->set(14 - $i, 8, $bit($i));
        }
        for ($i = 0; $i < 8; $i++) {
            $this->set($n - 1 - $i, 8, $bit($i));
        }
        for ($i = 8; $i < 15; $i++) {
            $this->set(8, $n - 15 + $i, $bit($i));
        }
        $this->set(8, $n - 8, 1);
    }

    /** @return list<int> data and error correction, in the order they are drawn */
    private function words(string $text, int $room, int $check, array $groups): array
    {
        $bits = '0100'.str_pad(decbin(strlen($text)), $this->version < 10 ? 8 : 16, '0', STR_PAD_LEFT);
        foreach (str_split($text) as $byte) {
            $bits .= str_pad(decbin(ord($byte)), 8, '0', STR_PAD_LEFT);
        }
        $bits .= str_repeat('0', min(4, $room * 8 - strlen($bits)));
        $bits = str_pad($bits, (int) (ceil(strlen($bits) / 8) * 8), '0');
        $data = array_map(bindec(...), str_split($bits, 8));
        for ($pad = 0xEC; count($data) < $room; $pad ^= 0xEC ^ 0x11) {
            $data[] = $pad;
        }
        $divisor = array_fill(0, $check, 0);
        $divisor[$check - 1] = 1;
        $root = 1;
        for ($i = 0; $i < $check; $i++) {
            for ($j = 0; $j < $check; $j++) {
                $divisor[$j] = self::times($divisor[$j], $root) ^ ($divisor[$j + 1] ?? 0);
            }
            $root = self::times($root, 2);
        }
        $blocks = [];
        $at = 0;
        foreach ($groups as [$count, $length]) {
            for ($i = 0; $i < $count; $i++) {
                $block = array_slice($data, $at, $length);
                $at += $length;
                $rest = array_fill(0, $check, 0);
                foreach ($block as $word) {
                    $factor = $word ^ array_shift($rest);
                    $rest[] = 0;
                    foreach ($divisor as $j => $part) {
                        $rest[$j] ^= self::times($part, $factor);
                    }
                }
                $blocks[] = [$block, $rest];
            }
        }
        $words = [];
        for ($i = 0; $i < max(array_map(fn ($block) => count($block[0]), $blocks)); $i++) {
            foreach ($blocks as $block) {
                if (isset($block[0][$i])) {
                    $words[] = $block[0][$i];
                }
            }
        }
        for ($i = 0; $i < $check; $i++) {
            foreach ($blocks as $block) {
                $words[] = $block[1][$i];
            }
        }

        return $words;
    }

    private static function times(int $x, int $y): int
    {
        $z = 0;
        for ($i = 7; $i >= 0; $i--) {
            $z = ($z << 1) ^ (($z >> 7) * 0x11D);
            $z ^= (($y >> $i) & 1) * $x;
        }

        return $z;
    }

    private function place(array $words, int $mask): void
    {
        $n = $this->size;
        $this->format($mask);
        $i = 0;
        $total = count($words) * 8;
        for ($right = $n - 1; $right >= 1; $right -= 2) {
            if ($right === 6) {
                $right = 5;
            }
            for ($step = 0; $step < $n; $step++) {
                for ($side = 0; $side < 2; $side++) {
                    $x = $right - $side;
                    $y = (($right + 1) & 2) === 0 ? $n - 1 - $step : $step;
                    if ($this->fixed[$y][$x]) {
                        continue;
                    }
                    $dark = $i < $total ? ($words[$i >> 3] >> (7 - ($i & 7))) & 1 : 0;
                    $i++;
                    $flip = match ($mask) {
                        0 => ($x + $y) % 2 === 0, 1 => $y % 2 === 0, 2 => $x % 3 === 0, 3 => ($x + $y) % 3 === 0,
                        4 => (intdiv($x, 3) + intdiv($y, 2)) % 2 === 0, 5 => $x * $y % 2 + $x * $y % 3 === 0,
                        6 => ($x * $y % 2 + $x * $y % 3) % 2 === 0, 7 => (($x + $y) % 2 + $x * $y % 3) % 2 === 0,
                    };
                    $this->cells[$y][$x] = $flip ? 1 - $dark : $dark;
                }
            }
        }
    }

    private function score(): int
    {
        $n = $this->size;
        $score = 0;
        $dark = 0;
        for ($way = 0; $way < 2; $way++) {
            for ($a = 0; $a < $n; $a++) {
                $line = '';
                for ($b = 0; $b < $n; $b++) {
                    $cell = $way === 0 ? $this->cells[$a][$b] : $this->cells[$b][$a];
                    $line .= $cell;
                    $dark += $way === 0 ? $cell : 0;
                }
                preg_match_all('/0{5,}|1{5,}/', $line, $runs);
                foreach ($runs[0] as $run) {
                    $score += strlen($run) - 2;
                }
                $score += 40 * (preg_match_all('/(?=00001011101)/', $line) + preg_match_all('/(?=10111010000)/', $line));
            }
        }
        for ($y = 0; $y < $n - 1; $y++) {
            for ($x = 0; $x < $n - 1; $x++) {
                $sum = $this->cells[$y][$x] + $this->cells[$y][$x + 1] + $this->cells[$y + 1][$x] + $this->cells[$y + 1][$x + 1];
                $score += $sum === 0 || $sum === 4 ? 3 : 0;
            }
        }

        return $score + 10 * (int) (abs($dark * 20 - $n * $n * 10) / ($n * $n));
    }
}
