<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Keys;
use Socket\Core\Ai\Settings;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Project;

/** Finds what fits a question in one knowledge base */
final class Search
{
    /** So many are compared in full. The rest was further away already by their signs. */
    private const NEAR = 400;

    private const WORDS = 300;

    public const METHODS = ['vector_search', 'full_text', 'hybrid'];

    /** The most that one search may bring */
    public const MOST = 200;

    /** @var array<string,list<float>> */
    private static array $asked = [];

    public function __construct(private Project $project, private Settings $settings, private Keys $keys) {}

    /**
     * @param  array  $base  the row of the knowledge base, with its configs as arrays
     * @param  list<string>  $sources  only in these, when any are named
     * @param  array<string,mixed>  $filter  only what has these values in its own details, or in those of its document
     * @return list<array{id:string,text:string,score:float,source_id:string,knowledge_base_id:string,meta:array}>
     */
    public function in(array $base, string $question, int $top, ?string $method = null, float $least = 0.0, array $sources = [], array $run = [], array $filter = []): array
    {
        $indexing = $base['indexing_config'];
        $how = $base['retrieval_config'];
        $method ??= $how['method'] ?? 'hybrid';
        if (! in_array($method, self::METHODS, true)) {
            throw new Fail(400, 'bad_method', "Retrieval method '{$method}' is not compatible with indexing strategy '".($indexing['strategy'] ?? 'chunk_embed')."'.");
        }
        $table = ($indexing['strategy'] ?? 'chunk_embed') === 'full_document' ? 'full_documents' : 'chunks';
        $all = (int) $this->project->db->value($this->project->sql("select count(*) from {ai.{$table}} where knowledge_base_id = ?"), [$base['id']]);
        if ($all === 0) {
            throw new Nothing('No '.($table === 'chunks' ? 'chunks' : 'documents').' indexed in this knowledge base. Add and index sources first.');
        }
        $top = max(1, min(self::MOST, $top));
        [$fewest, $most] = [max(0, (int) ($how['min_per_source'] ?? 0)), max(0, (int) ($how['max_per_source'] ?? 0))];
        $many = $fewest + $most > 0 ? self::NEAR : ($method === 'hybrid' ? max($top * 3, 20) : $top);
        $near = $method === 'full_text' ? [] : $this->byMeaning($base, $indexing, $question, $many, $this->only('item_id', $table, $sources, $filter), $run);
        $words = $method === 'vector_search' ? [] : $this->byWords($base, $table, $question, $many, $this->only('id', $table, $sources, $filter), $all, (string) ($how['ts_language'] ?? 'english'));
        if ($method === 'hybrid') {
            $weight = $how['vector_weight'] ?? $this->settings->get('HYBRID_DEFAULT_VECTOR_WEIGHT');
            $weight = is_numeric($weight) ? max(0.0, min(1.0, (float) $weight)) : 0.5;
            $scores = [];
            // The place in each list counts, since the two scores cannot be compared
            foreach ([[array_keys($near), $weight], [array_keys($words), 1 - $weight]] as [$ids, $share]) {
                foreach ($ids as $place => $id) {
                    $scores[$id] = ($scores[$id] ?? 0) + $share / (60 + $place + 1);
                }
            }
            arsort($scores);
        } else {
            $scores = $method === 'full_text' ? $words : array_filter($near, fn ($score) => $score >= $least);
        }
        $scores = $fewest + $most > 0 ? $this->shared($scores, $table, $top, $fewest, $most) : array_slice($scores, 0, $top, true);
        $rows = [];
        if ($scores !== []) {
            $marks = implode(', ', array_fill(0, count($scores), '?'));
            $rows = array_column($this->project->db->all($this->project->sql("select * from {ai.{$table}} where id in ({$marks})"), array_keys($scores)), null, 'id');
        }
        $found = [];
        foreach ($scores as $id => $score) {
            if (! isset($rows[$id])) {
                continue;
            }
            $row = $rows[$id];
            $meta = json_decode($row['meta'] ?: '{}', true) ?: [];
            isset($near[$id]) && $meta['vector_similarity_score'] = $near[$id];
            isset($words[$id]) && $meta['bm25_score'] = $words[$id];
            $method === 'hybrid' && $meta['hybrid_search_score'] = $score;
            $meta['retrieval_method'] = $method;
            $text = $row['text'] ?? '';
            if ($table === 'full_documents') {
                $meta += ['summary' => $row['summary'], 'full_text_path' => $row['full_text_path']];
                $text = (new Shelf($this->project))->read($row['full_text_path']) ?? $row['summary'];
            }
            $found[] = ['id' => $id, 'text' => $text, 'score' => (float) $score, 'source_id' => $row['source_id'], 'knowledge_base_id' => $base['id'], 'meta' => $meta];
        }

        return $found;
    }

    /**
     * So that one long document does not take all the places
     *
     * @param  array<string,float>  $scores  the best first
     * @return array<string,float>
     */
    private function shared(array $scores, string $table, int $top, int $fewest, int $most): array
    {
        $of = [];
        foreach (array_chunk(array_keys($scores), 500) as $some) {
            $of += array_column($this->project->db->all($this->project->sql("select id, source_id from {ai.{$table}} where id in (".implode(', ', array_fill(0, count($some), '?')).')'), $some), 'source_id', 'id');
        }
        $chosen = $counts = [];
        $take = function (string $id) use (&$chosen, &$counts, $of, $scores) {
            $chosen[$id] = $scores[$id];
            $counts[$of[$id]] = ($counts[$of[$id]] ?? 0) + 1;
        };
        $scores = array_intersect_key($scores, $of);
        if ($fewest > 0) {
            // The best pieces of every document that fits at all, of at most 50 documents
            foreach (array_keys($scores) as $id) {
                (isset($counts[$of[$id]]) ? $counts[$of[$id]] < ($most > 0 ? min($fewest, $most) : $fewest) : count($counts) < 50) && $take($id);
            }
        }
        foreach (array_keys($scores) as $id) {
            if (count($chosen) >= $top) {
                break;
            }
            ! isset($chosen[$id]) && ($most === 0 || ($counts[$of[$id]] ?? 0) < $most) && $take($id);
        }
        arsort($chosen);

        return array_slice($chosen, 0, self::MOST, true);
    }

    /** @return array<string,float> */
    private function byMeaning(array $base, array $indexing, string $question, int $many, array $only, array $run): array
    {
        $model = (string) ($indexing['embedding_model'] ?? $this->settings->get('CHUNK_EMBED_EMBEDDING_MODEL'));
        $key = $model."\0".$question;
        $asked = self::$asked[$key] ??= Vectors::of($model, $this->keys->for($model, $run), [$question], microtime(true) + 45)[0][0];
        self::$asked = array_slice(self::$asked, -20, null, true);
        $db = $this->project->db;
        $signs = Vectors::signs($asked);
        $apart = implode(' + ', array_map(fn ($at) => $db->mysql ? "bit_count(s{$at} ^ cast(? as signed))" : "bit_count((s{$at} # ?::bigint)::bit(64))", range(0, 7)));
        [$only, $values] = $only;
        $rows = $db->all($this->project->sql("select item_id, embedding from {ai.embeddings} where knowledge_base_id = ? and embedding_model = ? and dims = ?{$only} order by {$apart}, item_id limit ".self::NEAR), [$base['id'], $model, count($asked), ...$values, ...$signs]);
        $scores = [];
        foreach ($rows as $row) {
            $scores[$row['item_id']] = round(Vectors::near($asked, $row['embedding']), 6);
        }
        arsort($scores);

        return array_slice($scores, 0, $many, true);
    }

    /** @return array{0:string,1:list<string>} */
    private function only(string $id, string $table, array $sources, array $filter): array
    {
        $only = $sources === [] ? '' : ' and source_id in ('.implode(', ', array_fill(0, count($sources), '?')).')';
        $values = array_values($sources);
        if ($filter !== []) {
            $has = fn (string $column) => $this->project->db->mysql ? "json_contains({$column}, ?)" : "{$column} @> ?::jsonb";
            $only .= " and (source_id in (select fs.id from {ai.sources} fs where {$has('fs.metadata')}) or {$id} in (select fi.id from {ai.{$table}} fi where {$has('fi.meta')}))";
            $wanted = (string) json_encode($filter, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            array_push($values, $wanted, $wanted);
        }

        return [$only, $values];
    }

    /** @return array<string,float> */
    private function byWords(array $base, string $table, string $question, int $many, array $only, int $all, string $language): array
    {
        $words = Words::asked($question, $language);
        if ($words === []) {
            return [];
        }
        $db = $this->project->db;
        $column = $table === 'chunks' ? 'text' : 'summary';
        $name = $db->mysql ? "`{$column}`" : "\"{$column}\"";
        [$only, $values] = $only;
        $begin = "select id, {$name} as words from {ai.{$table}} where knowledge_base_id = ?{$only}";
        $plain = array_values(array_filter($words, fn ($word) => ! Words::dense($word) && mb_strlen($word) > 1));
        $dense = array_values(array_diff($words, $plain));
        $rows = [];
        if ($plain !== [] && $table === 'chunks') {
            $rows = $this->listed($begin, $name, $plain, [$base['id'], ...$values]);
        } else {
            $dense = $words;
        }
        if ($dense !== []) {
            // No list of words to look in: the database reads the texts
            $like = implode(' or ', array_fill(0, count($dense), $db->mysql ? "{$name} like ?" : "{$name} ilike ?"));
            $rows = [...$rows, ...$db->all($this->project->sql("{$begin} and ({$like}) limit ".self::WORDS), [$base['id'], ...$values, ...array_map(fn ($word) => '%'.addcslashes($word, '%_\\').'%', $dense)])];
        }

        return array_map(fn ($score) => round($score, 6), array_slice(Words::weigh($words, array_column($rows, 'words', 'id'), $all), 0, $many, true));
    }

    /** What the database's own list of words brings. The list is made when it is first needed. */
    private function listed(string $begin, string $name, array $words, array $values): array
    {
        $db = $this->project->db;
        if ($db->mysql) {
            $asked = implode(' ', array_map(fn ($word) => $word.'*', $words));
            $sql = $this->project->sql("{$begin} and match({$name}) against (? in boolean mode) order by match({$name}) against (? in boolean mode) desc limit ".self::WORDS);
            try {
                return $db->all($sql, [...$values, $asked, $asked]);
            } catch (DbError $error) {
                if (! WordList::make($this->project)) {
                    throw $error;
                }

                return $db->all($sql, [...$values, $asked, $asked]);
            }
        }
        $asked = implode(' | ', array_map(fn ($word) => "'".str_replace("'", "''", $word)."':*", $words));

        return $db->all($this->project->sql("{$begin} and to_tsvector('simple', {$name}) @@ to_tsquery('simple', ?) order by ts_rank_cd(to_tsvector('simple', {$name}), to_tsquery('simple', ?)) desc limit ".self::WORDS), [...$values, $asked, $asked]);
    }
}
