<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Time;

/** The log lines this install keeps in its own database. */
final class Logs
{
    public function __construct(private Project $project) {}

    /** @return array{0:string,1:list<mixed>} */
    private function filter(Request $request): array
    {
        $where = ['1 = 1'];
        $params = [];
        foreach (['from' => '>=', 'to' => '<='] as $name => $sign) {
            $time = strtotime((string) $request->param($name));
            if ($request->param($name) !== null && $time !== false) {
                $where[] = "created_at {$sign} ?";
                $params[] = gmdate('Y-m-d H:i:s', $time);
            }
        }
        if (preg_match('/^\d{4}-\d\d-\d\dT[\d:.]+Z$/', (string) $request->param('before'))) {
            $where[] = 'created_at < ?';
            $params[] = Time::parse($request->param('before'));
        }
        foreach (['service' => 'service', 'level' => 'level'] as $name => $column) {
            $values = array_filter(explode(',', (string) $request->param($name)));
            if ($values !== []) {
                $where[] = "{$column} in (".implode(',', array_fill(0, count($values), '?')).')';
                array_push($params, ...array_values($values));
            }
        }
        if ((string) $request->param('search') !== '') {
            $where[] = 'message like ?';
            $params[] = '%'.addcslashes($request->param('search'), '\\%_').'%';
        }

        return [implode(' and ', $where), $params];
    }

    public function answer(bool $chart, Request $request): Reply
    {
        [$where, $params] = $this->filter($request);
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        if (! $chart) {
            $limit = min(1000, max(1, (int) ($request->param('limit') ?: 100)));
            $rows = $db->all($sql("select id, service, level, message, context, created_at from {socket.logs} where {$where} order by id desc limit {$limit}"), $params);

            return Reply::json(['lines' => array_map(fn ($row) => ['id' => (string) $row['id'], 'time' => Time::zulu($row['created_at']), 'service' => $row['service'], 'level' => $row['level'], 'message' => $row['message'], 'fields' => json_decode($row['context'] ?? '{}')], $rows), 'complete' => count($rows) < $limit]);
        }
        $to = strtotime((string) $request->param('to')) ?: time();
        $from = min($to, strtotime((string) $request->param('from')) ?: $to - 3600);
        $step = 86400;
        foreach ([10, 30, 60, 300, 900, 1800, 3600, 10800, 21600, 43200] as $seconds) {
            if ($seconds >= ($to - $from) / 60) {
                $step = $seconds;
                break;
            }
        }
        $buckets = [];
        for ($at = $from - $from % $step; $at < $to; $at += $step) {
            $buckets[$at] = ['time' => gmdate('Y-m-d\TH:i:s.000\Z', $at), 'total' => 0, 'errors' => 0, 'warnings' => 0];
        }
        foreach ($db->all($sql("select created_at, level from {socket.logs} where {$where} order by id desc limit 20000"), $params) as $row) {
            $at = Time::unix($row['created_at']);
            $at -= $at % $step;
            if (isset($buckets[$at])) {
                $buckets[$at]['total']++;
                $buckets[$at]['errors'] += $row['level'] === 'error' ? 1 : 0;
                $buckets[$at]['warnings'] += in_array($row['level'], ['warn', 'warning'], true) ? 1 : 0;
            }
        }

        return Reply::json([
            'status' => ['available' => true, 'collecting' => true, 'retentionDays' => 14],
            'services' => $db->column($sql('select distinct service from {socket.logs} order by service')), 'step' => $step, 'buckets' => array_values($buckets),
        ]);
    }
}
