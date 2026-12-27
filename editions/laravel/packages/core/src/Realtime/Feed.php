<?php

namespace Socket\Core\Realtime;

use Socket\Core\Project;
use Socket\Core\Support\Time;

/**
 * Reads what is new in the outbox. Two writers can finish in another order than their numbers say,
 * so numbers of the last seconds are remembered instead of only the highest one.
 */
final class Feed
{
    private const SETTLED = 10;

    public function __construct(private Project $project) {}

    /** Where a reader that starts now begins. @return array{messages:array,changes:array} */
    public function start(): array
    {
        $mark = function (string $table, string $time): array {
            $db = $this->project->db;
            $from = Time::in(-self::SETTLED);
            $recent = $db->column($this->project->sql("select id from {{$table}} where {$time} >= ? order by id limit 5000"), [$from]);
            $last = $db->value($this->project->sql("select max(id) from {{$table}}"));

            return ['low' => $recent === [] ? (int) $last : (int) $recent[0] - 1, 'seen' => array_map(intval(...), $recent)];
        };

        return ['messages' => $mark('realtime.messages', 'inserted_at'), 'changes' => $mark('realtime.changes', 'created_at')];
    }

    /** @param array $mark changed to where the reader is now @param ?list<string> $topics null for all @return list<array> */
    public function messages(array &$mark, ?array $topics): array
    {
        return $topics === [] ? [] : $this->next('realtime.messages', 'inserted_at', $mark, $topics === null ? '' : 'and topic in ('.implode(',', array_fill(0, count($topics), '?')).')', $topics ?? []);
    }

    /** @param ?list<array{0:string,1:string}> $tables null for all @return list<array> */
    public function changes(array &$mark, ?array $tables): array
    {
        if ($tables === []) {
            return [];
        }
        $any = $tables === null || in_array('*', array_column($tables, 1), true);

        return $this->next('realtime.changes', 'created_at', $mark, $any ? '' : 'and table_name in ('.implode(',', array_fill(0, count($tables), '?')).')', $any ? [] : array_column($tables, 1));
    }

    private function next(string $table, string $time, array &$mark, string $more, array $params): array
    {
        $rows = $this->project->db->all($this->project->sql("select * from {{$table}} where id > ? {$more} order by id limit 1000"), [$mark['low'], ...$params]);
        if ($rows === []) {
            $mark['seen'] = [];

            return [];
        }
        $seen = array_flip($mark['seen']);
        $new = array_values(array_filter($rows, fn ($row) => ! isset($seen[(int) $row['id']])));
        $edge = time() - self::SETTLED;
        $mark['seen'] = [];
        foreach ($rows as $row) {
            if ($mark['seen'] === [] && Time::unix($row[$time]) < $edge) {
                $mark['low'] = (int) $row['id'];
            } else {
                $mark['seen'][] = (int) $row['id'];
            }
        }

        return $new;
    }

    /** Who is on these topics now. @param list<string> $topics @return array<string,array<string,array{key:string,meta:array}>> topic => ref => presence */
    public function presence(array $topics): array
    {
        $found = array_fill_keys($topics, []);
        if ($topics !== []) {
            foreach ($this->project->db->all($this->project->sql('select topic, presence_key, ref, meta from {realtime.presence} where topic in ('.implode(',', array_fill(0, count($topics), '?')).') and seen_at > ? order by id'), [...$topics, Time::in(-Session::GONE)]) as $row) {
                $found[$row['topic']][$row['ref']] = ['key' => $row['presence_key'], 'meta' => $row['meta']];
            }
        }

        return $found;
    }

    public function tidy(): void
    {
        $sql = $this->project->sql(...);
        $db = $this->project->db;
        $db->exec($sql('delete from {realtime.messages} where expires_at < ?'), [Time::now()]);
        $db->exec($sql('delete from {realtime.changes} where created_at < ?'), [Time::in(-Outbox::KEEP * 2)]);
        $db->exec($sql('delete from {realtime.presence} where seen_at < ?'), [Time::in(-Session::GONE)]);
        $db->exec($sql('delete from {realtime.sessions} where seen_at < ?'), [Time::in(-Session::GONE * 2)]);
    }
}
