<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Fail;
use Socket\Core\Project;

/** Counts requests by the minute, and puts the counts into the shape of the dashboard's charts. */
final class Traffic
{
    private const RANGES = ['60m' => [3600, 60], '3h' => [10_800, 180], '24h' => [86_400, 1200], '7d' => [604_800, 7200]];

    public static function count(Project $project, string $path, int $status, int $ms, int $in, int $out): void
    {
        if (! preg_match('#^/(rest|auth|storage|realtime|functions|graphql)/#', $path, $m)) {
            return;
        }
        $service = $m[1] === 'graphql' ? 'rest' : $m[1];
        $table = $project->sql('{socket.traffic}');
        $values = [gmdate('Y-m-d H:i:00'), $service, $status >= 400 && $status < 500 ? 1 : 0, $status >= 500 ? 1 : 0, $ms, $in, $out];
        $add = fn (callable $new) => implode(', ', array_map(fn ($name) => "{$name} = {$table}.{$name} + {$new($name)}", ['requests', 'client_errors', 'server_errors', 'ms', 'bytes_in', 'bytes_out']));
        try {
            $project->db->run("insert into {$table} (at, service, requests, client_errors, server_errors, ms, bytes_in, bytes_out) values (?, ?, 1, ?, ?, ?, ?, ?) "
                .($project->db->mysql ? 'on duplicate key update '.$add(fn ($name) => "values({$name})") : 'on conflict (at, service) do update set '.preg_replace('/(?<=^|, )\S+\./', '', $add(fn ($name) => "excluded.{$name}"))), $values);
        } catch (\Throwable $error) {
            // A count that is missed harms nobody. The answer has gone out already.
        }
    }

    public static function metrics(Project $project, string $range): array
    {
        [$span, $step] = self::RANGES[$range === '' ? '60m' : $range] ?? throw new Fail(400, 'unknown_range', 'Unknown range');
        $to = intdiv(time(), $step) * $step + $step;
        $from = $to - $span;
        $points = [];
        for ($at = $from; $at < $to; $at += $step) {
            $points[$at] = ['at' => gmdate('Y-m-d\TH:i:s.000\Z', $at)];
        }
        $rows = $project->db->all($project->sql('select * from {socket.traffic} where at >= ? and at < ? order by at'), [gmdate('Y-m-d H:i:s', $from), gmdate('Y-m-d H:i:s', $to)]);
        foreach ($rows as $row) {
            $time = strtotime(substr($row['at'], 0, 19).' UTC');
            $at = $from + intdiv($time - $from, $step) * $step;
            $sum = $points[$at]['api'][$row['service']] ?? ['requests' => 0, 'clientErrors' => 0, 'serverErrors' => 0, 'averageMs' => 0, 'bytesIn' => 0, 'bytesOut' => 0];
            $requests = $sum['requests'] + (int) $row['requests'];
            $points[$at]['api'][$row['service']] = ['requests' => $requests, 'clientErrors' => $sum['clientErrors'] + (int) $row['client_errors'], 'serverErrors' => $sum['serverErrors'] + (int) $row['server_errors'],
                'averageMs' => $requests === 0 ? null : round(($sum['averageMs'] * $sum['requests'] + (int) $row['ms']) / $requests, 1), 'bytesIn' => $sum['bytesIn'] + (int) $row['bytes_in'], 'bytesOut' => $sum['bytesOut'] + (int) $row['bytes_out']];
        }

        return ['from' => gmdate('Y-m-d\TH:i:s.000\Z', $from), 'to' => gmdate('Y-m-d\TH:i:s.000\Z', $to), 'points' => array_values($points)];
    }

    /** What each day added up to, for the charts of a custom report. The counts are kept for a week. */
    public static function days(Project $project, mixed $attribute, mixed $start, mixed $end): array
    {
        is_string($attribute) || throw new Fail(400, 'refused', 'Which figure?');
        [$start, $end] = array_map(fn ($day) => is_string($day) ? substr($day, 0, 10) : '', [$start, $end]);
        foreach ([$start, $end] as $day) {
            preg_match('/^\d{4}-\d\d-\d\d$/D', $day) || throw new Fail(400, 'refused', 'The first and the last day are dates');
        }
        $days = [];
        if (preg_match('/^total_(?:(rest|auth|storage|realtime)_)?(requests|egress|ingress)$/D', $attribute, $m)) {
            $sum = ['requests' => 'requests', 'egress' => 'bytes_out', 'ingress' => 'bytes_in'][$m[2]];
            $day = $project->db->mysql ? "date_format(at, '%Y-%m-%d')" : "to_char(at, 'YYYY-MM-DD')";
            $rows = $project->db->all($project->sql("select {$day} as period, sum({$sum}) as total from {socket.traffic} where at >= ? and at <= ?".($m[1] === '' ? '' : ' and service = ?').' group by 1 order by 1'), ["{$start} 00:00:00", "{$end} 23:59:59", ...$m[1] === '' ? [] : [$m[1]]]);
            $days = array_map(fn ($row) => ['period_start' => $row['period'], $attribute => (int) $row['total']], $rows);
        }
        $values = array_column($days, $attribute);

        return ['data' => $days, 'format' => isset($m[2]) && $m[2] !== 'requests' ? 'bytes' : '', 'total' => array_sum($values), 'yAxisLimit' => max([0, ...$values]), 'hasNoData' => $values === []];
    }

    /** What people did, from the tables of the sign-in part */
    public static function auth(Project $project, string $range): array
    {
        [$span] = self::RANGES[$range === '' ? '60m' : $range] ?? throw new Fail(400, 'unknown_range', 'Unknown range');
        $since = gmdate('Y-m-d H:i:s', time() - $span);
        $count = fn (string $sql, array $params = []) => (int) $project->db->value($project->sql("select count({$sql}"), $params);

        return ['totalUsers' => $count('*) from {auth.users} where deleted_at is null'), 'newUsers' => $count('*) from {auth.users} where created_at >= ?', [$since]), 'signIns' => $count('*) from {auth.sessions} where created_at >= ?', [$since]),
            'activeUsers' => $count('distinct user_id) from {auth.sessions} where coalesce(refreshed_at, created_at) >= ?', [$since]), 'passwordResets' => $count('*) from {auth.users} where recovery_sent_at >= ?', [$since])];
    }

    /** @return list<array{name:string,files:int,bytes:int}> the largest first */
    public static function storage(Project $project): array
    {
        $size = $project->db->mysql ? "cast(json_unquote(json_extract(metadata, '$.size')) as decimal(20))" : "(metadata->>'size')::bigint";
        $buckets = [];
        foreach ($project->db->all($project->sql('select id, name from {storage.buckets}')) as $row) {
            $buckets[$row['id']] = ['name' => $row['name'], 'files' => 0, 'bytes' => 0];
        }
        foreach (['storage.objects', 'storage.object_versions'] as $table) {
            foreach ($project->db->all($project->sql("select bucket_id, count(*) as n, coalesce(sum({$size}), 0) as b from {{$table}} group by bucket_id")) as $row) {
                if (isset($buckets[$row['bucket_id']])) {
                    $buckets[$row['bucket_id']]['files'] += $table === 'storage.objects' ? (int) $row['n'] : 0;
                    $buckets[$row['bucket_id']]['bytes'] += (int) $row['b'];
                }
            }
        }
        usort($buckets, fn ($a, $b) => $b['bytes'] <=> $a['bytes'] ?: strcmp($a['name'], $b['name']));

        return $buckets;
    }
}
