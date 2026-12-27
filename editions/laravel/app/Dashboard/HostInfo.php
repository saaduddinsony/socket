<?php

namespace App\Dashboard;

use Socket\Core\Project;

/** What can be said about the host from inside a website: little about the machine, more about what Socket itself uses. */
final class HostInfo
{
    public static function size(int|float $bytes): string
    {
        foreach (['bytes', 'KB', 'MB', 'GB', 'TB'] as $unit) {
            if ($bytes < 1024 || $unit === 'TB') {
                return ($unit === 'bytes' ? (string) $bytes : rtrim(rtrim(number_format($bytes, 1, '.', ''), '0'), '.')).' '.$unit;
            }
            $bytes /= 1024;
        }
    }

    public function describe(Project $project): array
    {
        $db = $project->db;
        if ($db->mysql) {
            $bytes = (int) $db->value('select coalesce(sum(data_length + index_length), 0) from information_schema.tables where table_schema = database()');
            $limit = $db->one("show variables like 'max_user_connections'");
            $most = (int) ($limit['Value'] ?? 0) ?: (int) ($db->one("show variables like 'max_connections'")['Value'] ?? 0);
            $open = (int) ($db->one("show status like 'Threads_connected'")['Value'] ?? 0);
        } else {
            $bytes = (int) $db->value('select pg_database_size(current_database())');
            $most = (int) $db->value("select current_setting('max_connections')::int");
            $open = (int) $db->value('select count(*) from pg_stat_activity');
        }
        $total = (float) (function_exists('disk_total_space') ? @disk_total_space($project->config['data_dir']) : 0);
        $free = (float) (function_exists('disk_free_space') ? @disk_free_space($project->config['data_dir']) : 0);
        $memory = ini_parse_quantity((string) ini_get('memory_limit'));

        return [
            'cpu' => null,
            'memory' => ['usedPercent' => 0, 'usedFormatted' => self::size(memory_get_peak_usage(true)), 'totalFormatted' => $memory > 0 ? self::size($memory) : 'No limit'],
            'disk' => ['usedPercent' => $total > 0 ? round(($total - $free) / $total * 100, 1) : 0, 'usedFormatted' => self::size($total - $free), 'totalFormatted' => self::size($total)],
            'database' => ['status' => 'healthy', 'size' => self::size($bytes), 'sizeBytes' => $bytes, 'activeConnections' => $open, 'maxConnections' => $most, 'cacheHitRatio' => 0, 'version' => $db->mysql ? ($db->maria ? 'MariaDB ' : 'MySQL ').$db->version : 'PostgreSQL '.$db->version],
            'host' => ['hostname' => (string) parse_url($project->config['url'] ?? '', PHP_URL_HOST), 'platform' => 'PHP '.PHP_VERSION, 'arch' => php_uname('m'), 'region' => 'This server', 'coordinates' => null, 'locationConfigured' => false, 'locationSource' => 'none'],
            'server' => ['id' => 'main', 'name' => 'This server', 'role' => 'main', 'state' => 'connected'],
            'servers' => [['id' => 'main', 'name' => 'This server', 'coordinates' => null]],
            'services' => [],
        ];
    }
}
