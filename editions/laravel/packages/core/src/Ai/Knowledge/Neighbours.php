<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Project;

/** Brings along what stands around the sections that a search found: those that they refer to, and the table of contents */
final class Neighbours
{
    public const USUAL = ['include_children' => false, 'max_children_per_parent' => 3, 'max_referenced_nodes' => 10, 'include_doc_toc' => true];

    public const MOST = ['max_children_per_parent' => 20, 'max_referenced_nodes' => 100];

    /** So many lines of a table of contents */
    private const LINES = 200;

    /** What a section holds, at the most, when it is only a heading over others */
    private const BELOW = 4000;

    public function __construct(private Project $project) {}

    /** @param list<array> $found @return list<array> with what they refer to after them */
    public function added(array $base, array $found): array
    {
        $how = is_array($base['retrieval_config']['graph_expansion'] ?? null) ? $base['retrieval_config']['graph_expansion'] : [];
        $how += self::USUAL;
        $have = $wanted = [];
        foreach ($found as $one) {
            $have[$one['meta']['toc_id'].' '.$one['meta']['node_id']] = true;
        }
        foreach ($found as $one) {
            foreach ($one['meta']['referenced_nodes'] ?? [] as $to) {
                $name = $one['meta']['toc_id'].' '.$to;
                if (! isset($have[$name])) {
                    $wanted[$name] = [($wanted[$name][0] ?? 0) + 1, max($wanted[$name][1] ?? -INF, $one['score']), $one['meta']['toc_id'], $to];
                }
            }
        }
        // First what more than one of them refers to, then what the better ones refer to
        uksort($wanted, fn ($a, $b) => [-$wanted[$a][0], -$wanted[$a][1], $a] <=> [-$wanted[$b][0], -$wanted[$b][1], $b]);
        $wanted = array_slice($wanted, 0, max(0, min(self::MOST['max_referenced_nodes'], (int) $how['max_referenced_nodes'])), true);
        if ($wanted === []) {
            return $found;
        }
        $scores = array_column($found, 'score');
        $least = min($scores);
        $step = max(abs($least), 1e-6) * 0.01;
        $db = $this->project->db;
        $rows = [];
        foreach ($db->all($this->project->sql('select * from {ai.graph_index_nodes} where '.implode(' or ', array_fill(0, count($wanted), '(toc_id = ? and node_id = ?)'))), array_merge(...array_map(fn ($one) => [$one[2], (string) $one[3]], array_values($wanted)))) as $row) {
            $rows["{$row['toc_id']} {$row['node_id']}"] = $row;
        }
        $new = [];
        if ($how['include_doc_toc'] && $rows !== []) {
            foreach (array_values(array_unique(array_column($rows, 'toc_id'))) as $toc) {
                $of = $db->one($this->project->sql('select t.*, (select count(*) from {ai.graph_index_nodes} n where n.toc_id = t.id) as many from {ai.graph_index_toc} t where t.id = ?'), [$toc]);
                $lines = $db->all($this->project->sql('select node_id, title, depth from {ai.graph_index_nodes} where toc_id = ? order by node_id limit '.self::LINES), [$toc]);
                $new[] = ['id' => $toc, 'text' => Tree::outline($lines).($of['many'] > self::LINES ? "\n… (".($of['many'] - self::LINES).' more sections)' : ''), 'score' => $least - $step, 'source_id' => $of['source_id'], 'knowledge_base_id' => $base['id'],
                    'meta' => ['toc_id' => $toc, 'doc_name' => $of['doc_name'], 'headers' => ['Table of contents'], 'retrieval_method' => 'graph_toc', 'score_type' => 'graph_doc_outline', 'pages' => []]];
            }
        }
        $children = [];
        foreach (array_keys($wanted) as $name) {
            if (! isset($rows[$name])) {
                continue;
            }
            $have[$name] = true;
            $new[] = $this->item($rows[$name], $least - 2 * $step, 'graph_expansion', 'graph_neighbor');
        }
        $many = max(0, min(self::MOST['max_children_per_parent'], (int) $how['max_children_per_parent']));
        foreach ($how['include_children'] && $many > 0 ? array_intersect_key($rows, $wanted) : [] as $row) {
            $left = $many;
            foreach ($db->all($this->project->sql('select * from {ai.graph_index_nodes} where toc_id = ? and parent_node_id = ? order by node_id limit 200'), [$row['toc_id'], $row['node_id']]) as $child) {
                $name = "{$child['toc_id']} {$child['node_id']}";
                if ($left > 0 && ! isset($have[$name])) {
                    $have[$name] = true;
                    $left--;
                    $children[] = $this->item($child, $least - 3 * $step, 'graph_expansion_child', 'graph_neighbor_child');
                }
            }
        }

        return [...$found, ...$new, ...$children];
    }

    private function item(array $row, float $score, string $method, string $type): array
    {
        return ['id' => $row['id'], 'text' => $this->text('graph_index', $row), 'score' => $score, 'source_id' => $row['source_id'], 'knowledge_base_id' => $row['knowledge_base_id'], 'meta' => ['retrieval_method' => $method, 'score_type' => $type] + self::meta($row)];
    }

    public static function meta(array $row): array
    {
        $meta = json_decode($row['meta'] ?: '{}', true) ?: [];
        $refers = array_key_exists('referenced_nodes', $row) ? ['referenced_nodes' => json_decode($row['referenced_nodes'] ?? '[]', true) ?: []] : [];

        return ['node_id' => $row['node_id'], 'toc_id' => $row['toc_id'], 'title' => $row['title'], 'parent_node_id' => $row['parent_node_id']] + $refers + $meta;
    }

    /** What a section says. A heading with nothing under it but other sections says what those say. */
    public function text(string $strategy, array $row): string
    {
        if ($row['tokens'] - Chunks::tokens($row['title']) > 40) {
            return $row['text'];
        }
        $text = $row['text'];
        $left = self::BELOW;
        foreach ($this->project->db->all($this->project->sql("select depth, text, tokens from {ai.{$strategy}_nodes} where toc_id = ? and node_id > ? order by node_id limit 60"), [$row['toc_id'], $row['node_id']]) as $below) {
            if ($below['depth'] <= $row['depth'] || $below['tokens'] > $left) {
                break;
            }
            $text .= "\n\n".$below['text'];
            $left -= $below['tokens'];
        }

        return $text;
    }
}
