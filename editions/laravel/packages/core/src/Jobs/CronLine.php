<?php

namespace Socket\Core\Jobs;

use Socket\Core\Sql\SqlError;

/** A cron line in UTC: five fields, or "30 seconds" as pg_cron takes it (run once a minute here). */
final class CronLine
{
    private const NAMES = [3 => ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], 4 => ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']];

    private const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

    /** @return list<array<int,true>> the minutes, hours, days, months and weekdays that match */
    public static function parse(string $line): array
    {
        $line = trim(strtolower($line));
        $line = ['@hourly' => '0 * * * *', '@daily' => '0 0 * * *', '@midnight' => '0 0 * * *', '@weekly' => '0 0 * * 0', '@monthly' => '0 0 1 * *', '@yearly' => '0 0 1 1 *', '@annually' => '0 0 1 1 *'][$line] ?? $line;
        if (preg_match('/^([1-5]?\d) seconds?$/', $line)) {
            $line = '* * * * *';
        }
        $fields = preg_split('/\s+/', $line);
        if (count($fields) !== 5) {
            throw new SqlError("invalid schedule: {$line}", '22023', hint: 'Use five fields, as in "*/5 * * * *".');
        }
        $sets = [];
        foreach ($fields as $index => $field) {
            [$low, $high] = self::RANGES[$index];
            $set = [];
            foreach (explode(',', $field) as $part) {
                if (! preg_match('/^(\*|[a-z0-9]+)(?:-([a-z0-9]+))?(?:\/(\d+))?$/', $part, $m)) {
                    throw new SqlError("invalid schedule: {$line}", '22023');
                }
                $step = max(1, (int) ($m[3] ?? 1));
                if ($m[1] === '*') {
                    [$from, $to] = [$low, $high];
                } else {
                    $from = self::number($m[1], $index, $line);
                    $to = ($m[2] ?? '') !== '' ? self::number($m[2], $index, $line) : (isset($m[3]) ? $high : $from);
                }
                if ($from < $low || $to > $high || $from > $to) {
                    throw new SqlError("invalid schedule: {$line}", '22023');
                }
                for ($n = $from; $n <= $to; $n += $step) {
                    $set[$index === 4 ? $n % 7 : $n] = true;
                }
            }
            $sets[] = $set;
        }
        $sets['anyDay'] = [$fields[2] === '*' || str_starts_with($fields[2], '*/'), $fields[4] === '*' || str_starts_with($fields[4], '*/')];

        return $sets;
    }

    private static function number(string $text, int $index, string $line): int
    {
        if (ctype_digit($text)) {
            return (int) $text;
        }
        $at = array_search(substr($text, 0, 3), self::NAMES[$index] ?? [], true);
        if ($at === false) {
            throw new SqlError("invalid schedule: {$line}", '22023');
        }

        return $index === 3 ? $at + 1 : $at;
    }

    public static function matches(string $line, \DateTimeImmutable $minute): bool
    {
        $sets = self::parse($line);
        if (! isset($sets[0][(int) $minute->format('i')], $sets[1][(int) $minute->format('G')], $sets[3][(int) $minute->format('n')])) {
            return false;
        }
        $day = isset($sets[2][(int) $minute->format('j')]);
        $weekday = isset($sets[4][(int) $minute->format('w')]);

        // When both days are given, one of them is enough
        return $sets['anyDay'][0] || $sets['anyDay'][1] ? $day && $weekday : $day || $weekday;
    }

    /** Whether a job is due, given when it last ran. A cron that comes late still runs it, once. */
    public static function due(string $line, ?int $last, int $now, string $zone = 'UTC'): bool
    {
        $now -= $now % 60;
        $from = max($last === null ? $now : $last - $last % 60 + 60, $now - 3600);
        $zone = new \DateTimeZone($zone);
        for ($minute = $from; $minute <= $now; $minute += 60) {
            if (self::matches($line, (new \DateTimeImmutable("@{$minute}"))->setTimezone($zone))) {
                return true;
            }
        }

        return false;
    }
}
