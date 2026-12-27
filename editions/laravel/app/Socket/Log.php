<?php

namespace App\Socket;

use Monolog\Formatter\LineFormatter;
use Monolog\Handler\AbstractProcessingHandler;
use Monolog\Level;
use Monolog\Logger;
use Monolog\LogRecord;

/**
 * The log: a file for each day, kept for two weeks. It begins with a line that ends the program, like
 * the settings, so that no web server shows it, whether or not it reads .htaccess.
 */
final class Log extends AbstractProcessingHandler
{
    public const START = "<?php exit; ?>\n";

    /** More than this in one day is the same thing over and over */
    private const MOST = 5 << 20;

    public function __invoke(array $config): Logger
    {
        return new Logger('socket', [new self($config['level'] ?? Level::Warning)]);
    }

    protected function getDefaultFormatter(): LineFormatter
    {
        $lines = new LineFormatter(null, null, true, true);
        $lines->includeStacktraces();

        return $lines;
    }

    /** Never fails: a log that cannot be written is no reason to refuse a request */
    protected function write(LogRecord $record): void
    {
        $folder = Install::here()->path('laravel/logs');
        $path = "{$folder}/socket-".gmdate('Y-m-d').'.php';
        $file = @fopen($path, 'cb');
        if ($file === false || ! flock($file, LOCK_EX)) {
            return;
        }
        fseek($file, 0, SEEK_END);
        $size = (int) ftell($file);
        if ($size < strlen(self::START)) {
            // New, or cut off by a full disk: nothing may stand in it without its first line
            ftruncate($file, 0);
            rewind($file);
            @chmod($path, 0600);
            if (@fwrite($file, self::START) !== strlen(self::START) || ! fflush($file)) {
                ftruncate($file, 0);
                fclose($file);

                return;
            }
            foreach (glob("{$folder}/socket-*.php") ?: [] as $old) {
                if (basename($old, '.php') < 'socket-'.gmdate('Y-m-d', time() - 14 * 86400)) {
                    @unlink($old);
                }
            }
        }
        if ($size < self::MOST) {
            @fwrite($file, $record->formatted);
        }
        fclose($file);
    }
}
