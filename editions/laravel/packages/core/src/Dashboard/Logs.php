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
        $times = array_map(Time::unix(...), $db->column($sql("select created_at from {socket.logs} where {$where} order by id desc limit 20000"), $params));
        $buckets = [];
        foreach ($times as $time) {
            $at = $time - $time % 3600;
            $buckets[$at] = ($buckets[$at] ?? 0) + 1;
        }
        ksort($buckets);

        return Reply::json(['status' => ['available' => true, 'retention_days' => 14], 'services' => $db->column($sql('select distinct service from {socket.logs} order by service')), 'step' => 3600, 'buckets' => array_map(fn ($at, $count) => ['time' => gmdate('c', $at), 'count' => $count, 'errors' => 0], array_keys($buckets), $buckets)]);
    }
}
