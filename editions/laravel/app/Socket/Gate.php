<?php

namespace App\Socket;

/**
 * Every request and every command holds a shared lock on index.php while it uses the program. Who changes the
 * program needs the lock alone, so nobody ever runs with half of it. What happens then stands in index.php.
 */
final class Gate
{
    /** @var resource|false|null of this request: index.php opened it */
    private static $gate = null;

    public static function note(): string
    {
        return Install::here()->web.'/data-update.php';
    }

    /** @return resource|false */
    private static function handle()
    {
        return self::$gate ??= is_resource($GLOBALS['socketGate'] ?? null) ? $GLOBALS['socketGate'] : @fopen(Install::here()->web.'/index.php', 'r');
    }

    /** For a command: false while the program is being changed */
    public static function enter(): bool
    {
        $gate = self::handle();
        $busy = 0;
        $gate && @flock($gate, LOCK_SH | LOCK_NB, $busy);
        clearstatcache(true, self::note());

        return ! $busy && ! is_file(self::note());
    }

    /** A command that waits lets go, so that an update can come in between */
    public static function leave(): void
    {
        ($gate = self::handle()) && @flock($gate, LOCK_UN);
    }

    /** Whether locks work here at all: some network disks have none */
    public static function works(): bool
    {
        $other = @fopen(Install::here()->web.'/index.php', 'r');

        return $other !== false && @flock($other, LOCK_SH | LOCK_NB, $busy) || ! empty($busy);
    }

    /** Waits until nobody else uses the program, and keeps it that way until this request ends */
    public static function alone(float $until): bool
    {
        $gate = self::handle();
        while ($gate) {
            if (@flock($gate, LOCK_EX | LOCK_NB)) {
                return true;
            }
            if (microtime(true) > $until) {
                return false;
            }
            usleep(100_000);
        }

        return false;
    }

    /** Writes how far a change of the program is, see index.php */
    public static function write(string $phase, array $change): bool
    {
        $text = "<?php exit; ?>\n".json_encode(['phase' => $phase, 'at' => time()] + $change);
        $temporary = Install::here()->web.'/data-update.'.bin2hex(random_bytes(6)).'.php';
        if (@file_put_contents($temporary, $text) !== strlen($text) || ! @rename($temporary, self::note())) {
            @unlink($temporary);

            return false;
        }

        return true;
    }
}
