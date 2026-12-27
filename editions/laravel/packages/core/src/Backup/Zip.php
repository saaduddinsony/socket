<?php

namespace Socket\Core\Backup;

/** Writes a zip file straight to the reader, without room for a second copy on the disk. The parts are not packed again. */
final class Zip
{
    /** @param array<string,string> $files name in the zip => path on the disk */
    public static function size(array $files): int
    {
        $size = 0;
        foreach ($files as $name => $path) {
            // Header, extra field with the long sizes, data, note after the data, and the line in the list
            $size += 30 + strlen($name) + 20 + (int) filesize($path) + 24 + 46 + strlen($name) + 28;
        }

        return $size + 56 + 20 + 22;
    }

    /** @param array<string,string> $files */
    public static function send(array $files): void
    {
        $at = 0;
        $list = '';
        foreach ($files as $name => $path) {
            $size = (int) filesize($path);
            [$time, $day] = self::stamp((int) filemtime($path));
            // Bit 3: the checksum comes after the data. Bit 11: names are UTF-8.
            $head = pack('VvvvvvVVVvv', 0x04034B50, 45, 0x0808, 0, $time, $day, 0, 0xFFFFFFFF, 0xFFFFFFFF, strlen($name), 20).$name.pack('vvPP', 1, 16, $size, $size);
            echo $head;
            $sum = hash_init('crc32b');
            $input = fopen($path, 'rb');
            $left = $size;
            while ($left > 0 && ($part = fread($input, min($left, 262_144))) !== false && $part !== '') {
                hash_update($sum, $part);
                $left -= strlen($part);
                echo $part;
                flush();
            }
            fclose($input);
            $crc = hexdec(hash_final($sum));
            echo pack('VVPP', 0x08074B50, $crc, $size, $size);
            $list .= pack('VvvvvvvVVVvvvvvVV', 0x02014B50, 45, 45, 0x0808, 0, $time, $day, $crc, 0xFFFFFFFF, 0xFFFFFFFF, strlen($name), 28, 0, 0, 0, 0, 0xFFFFFFFF).$name.pack('vvPPP', 1, 24, $size, $size, $at);
            $at += strlen($head) + $size + 24;
        }
        $count = count($files);
        echo $list, pack('VPvvVVPPPP', 0x06064B50, 44, 45, 45, 0, 0, $count, $count, strlen($list), $at), pack('VVPV', 0x07064B50, 0, $at + strlen($list), 1), pack('VvvvvVVv', 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0);
    }

    /** @return array{0:int,1:int} */
    private static function stamp(int $time): array
    {
        $at = getdate(max($time, 315_619_200));

        return [$at['hours'] << 11 | $at['minutes'] << 5 | $at['seconds'] >> 1, ($at['year'] - 1980) << 9 | $at['mon'] << 5 | $at['mday']];
    }
}
