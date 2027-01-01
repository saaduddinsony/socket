<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Keys;
use Socket\Core\Ai\LlmError;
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

    public const METHODS = ['vector_search', 'full_text', 'hybrid', 'tree_search'];

    /** The most that one search may bring */
    public const MOST = 200;

    /** @var array<string,list<float>> */
    private static array $asked = [];

    /** Why the last search was not reranked, though it should have been */
    public ?string $failed = null;

    public function __construct(private Project $project, private Settings $settings, private Keys $keys) {}

    /**
     * @param  array  $base  the row of the knowledge base, with its configs as arrays
     * @param  list<string>  $sources  only in these, when any are named
     * @param  array<string,mixed>  $filter  only what has these values in its own details, or in those of its document
     * @param  ?Question  $asked  the question as it is best looked for, when somebody worked that out already
     * @return list<array{id:string,text:string,score:float,source_id:string,knowledge_base_id:string,meta:array}>
     */
    public function in(array $base, string $question, int $top, ?string $method = null, float $least = 0.0, array $sources = [], array $run = [], array $filter = [], ?Question $asked = null): array
    {
        $indexing = $base['indexing_config'];
        $how = $base['retrieval_config'];
        $strategy = Kinds::name($indexing);
        $kind = Kinds::of($indexing);
        $method = self::method($base, $method);
        if (! in_array($method, Kinds::methods($indexing), true)) {
            throw new Fail(400, 'bad_method', "Retrieval method '{$method}' is not compatible with indexing strategy '{$strategy}'.");
        }
        $table = $kind['table'];
        $all = (int) $this->project->db->value($this->project->sql("select count(*) from {ai.{$table}} where knowledge_base_id = ?"), [$base['id']]);
        if ($all === 0) {
            throw new Nothing("No {$kind['things']} indexed in this knowledge base. Add and index sources first.");
        }
        $top = max(1, min(self::MOST, $top));
        [$fewest, $most] = [max(0, (int) ($how['min_per_source'] ?? 0)), max(0, (int) ($how['max_per_source'] ?? 0))];
        $ranker = is_string($how['reranker']['model'] ?? null) && $how['reranker']['model'] !== '' ? $how['reranker']['model'] : null;
        // With a second look, more of what was found first
        $first = $ranker === null ? $top : max($top, min(self::MOST, (int) ($how['reranker']['candidate_count'] ?? $this->settings->get('RERANKER_CANDIDATE_COUNT'))));
        $asked ??= Question::of($question, $how, $this->settings, $this->keys, null, $run);
        $many = $fewest + $most > 0 ? self::NEAR : ($method === 'hybrid' ? max($first * 3, 20) : $first);
        $tree = $method === 'tree_search' ? (new TreeSearch($this->project, $this->settings, $this->keys))->find($base, $asked->meaning, min(100, $fewest + $most > 0 ? max(20, $first * 3) : $first), $this->only(null, $table, $sources, $filter), $run) : null;
        $near = $tree !== null || $method === 'full_text' ? [] : $this->byMeaning($base, $indexing, $asked->meaning, $many, $this->only('item_id', $table, $sources, $filter), $run);
        $words = $tree !== null || $method === 'vector_search' ? [] : $this->byWords($base, $kind, $asked->words, $many, $this->only('id', $table, $sources, $filter), $all, (string) ($how['ts_language'] ?? 'english'));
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
            $scores = $tree ?? ($method === 'full_text' ? $words : array_filter($near, fn ($score) => $score >= $least));
        }
        $scores = $fewest + $most > 0 ? $this->shared($scores, $table, $first, $fewest, $most) : array_slice($scores, 0, $first, true);
        $rows = [];
        if ($scores !== []) {
            $marks = implode(', ', array_fill(0, count($scores), '?'));
            $rows = array_column($this->project->db->all($this->project->sql("select * from {ai.{$table}} where id in ({$marks})"), array_keys($scores)), null, 'id');
        }
        $details = (new Details($this->project, $this->settings, $this->keys))->of($base['id'], array_keys($rows));
        $around = new Neighbours($this->project);
        $found = [];
        foreach ($scores as $id => $score) {
            if (! isset($rows[$id])) {
                continue;
            }
            $row = $rows[$id];
            $meta = $kind['toc'] === null ? (json_decode($row['meta'] ?: '{}', true) ?: []) : Neighbours::meta($row);
            isset($near[$id]) && $meta['vector_similarity_score'] = $near[$id];
            isset($words[$id]) && $meta['bm25_score'] = $words[$id];
            $method === 'hybrid' && $meta['hybrid_search_score'] = $score;
            $meta['retrieval_method'] = $method;
            isset($details[$id]) && $meta['enrichment'] = $details[$id];
            $text = $kind['toc'] === null ? $row['text'] ?? '' : $around->text($strategy, $row);
            $tree === null || $meta['score_type'] = 'rank_position';
            if ($table === 'full_documents') {
                $meta += ['summary' => $row['summary'], 'full_text_path' => $row['full_text_path']];
                $text = (new Shelf($this->project))->read($row['full_text_path']) ?? $row['summary'];
            } elseif ($strategy === 'doc2json') {
                $meta += ['extracted_json' => json_decode($row['extracted_json']), 'json_schema' => json_decode($row['json_schema'])];
                $text = self::extracted($row);
            }
            $found[$id] = ['id' => $id, 'text' => $text, 'score' => (float) $score, 'source_id' => $row['source_id'], 'knowledge_base_id' => $base['id'], 'meta' => $meta];
        }
        if ($ranker !== null && $found !== []) {
            $found = $this->ranked($ranker, $asked->meaning, $found, ['model' => $ranker, 'candidate_count' => $first]);
            $scores = array_map(fn ($one) => $one['score'], $found);
            $scores = $fewest + $most > 0 ? $this->shared($scores, $table, $top, $fewest, $most) : array_slice($scores, 0, $top, true);
            $found = array_map(fn ($id) => $found[$id], array_keys($scores));
        }

        return $strategy === 'graph_index' && $found !== [] ? $around->added($base, array_values($found)) : array_values($found);
    }

    /** The way to search that was asked for, or else the one that the knowledge base is set to */
    public static function method(array $base, ?string $method = null): string
    {
        $method ??= $base['retrieval_config']['method'] ?? null;

        return is_string($method) ? $method : Kinds::methods($base['indexing_config'])[0];
    }

    /** What was taken out of a document, as an answer reads it */
    public static function extracted(array $row): string
    {
        return "{$row['summary']}\n\nExtracted data:\n".json_encode(json_decode($row['extracted_json']), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
    }

    /** @param array<string,array> $found @return array<string,array> in the order of a reranker. When it fails, they stay as they are. */
    private function ranked(string $model, string $question, array $found, array $config): array
    {
        $texts = array_map(function ($one) {
            $about = [...($headers = $one['meta']['headers'] ?? []) === [] ? [] : ['Section: '.implode(' > ', $headers)], ...($details = Details::lines($one['meta'])) === [] ? [] : ['Metadata: '.implode(', ', $details)]];

            return ($about === [] ? '' : implode("\n", $about)."\n\n").$one['text'];
        }, array_values($found));
        try {
            $scores = Ranker::rank($this->settings, $model, $question, $texts);
        } catch (LlmError $error) {
            $this->failed = $error->getMessage();
            $this->project->host?->log('ai', 'warning', "Search results were not reranked: {$this->failed}");

            return $found;
        }
        $ids = array_keys($found);
        $new = [];
        foreach ($scores as $at => $score) {
            $one = $found[$ids[$at]];
            $new[$ids[$at]] = ['score' => $score, 'meta' => $one['meta'] + ['reranker_score' => $score, 'reranker_config' => $config]] + $one;
        }

        return $new;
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

    /** @param ?string $id what a piece is known by, or null where only documents are chosen @return array{0:string,1:list<string>} */
    private function only(?string $id, string $table, array $sources, array $filter): array
    {
        $only = $sources === [] ? '' : ' and source_id in ('.implode(', ', array_fill(0, count($sources), '?')).')';
        $values = array_values($sources);
        if ($filter !== []) {
            $has = fn (string $column) => $this->project->db->mysql ? "json_contains({$column}, ?)" : "{$column} @> ?::jsonb";
            $only .= " and (source_id in (select fs.id from {ai.sources} fs where {$has('fs.metadata')}) or ".($id === null ? '1 = 0' : "{$id} in (select fi.id from {ai.{$table}} fi where {$has('fi.meta')})").')';
            $wanted = (string) json_encode($filter, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            array_push($values, ...($id === null ? [$wanted] : [$wanted, $wanted]));
        }

        return [$only, $values];
    }

    /** @return array<string,float> */
    private function byWords(array $base, array $kind, string $question, int $many, array $only, int $all, string $language): array
    {
        $words = Words::asked($question, $language);
        if ($words === []) {
            return [];
        }
        $db = $this->project->db;
        [$table, $column] = [$kind['table'], $kind['words']];
        $name = $db->mysql ? "`{$column}`" : "\"{$column}\"";
        [$only, $values] = $only;
        $begin = "select id, {$name} as words from {ai.{$table}} where knowledge_base_id = ?{$only}";
        $plain = array_values(array_filter($words, fn ($word) => ! Words::dense($word) && mb_strlen($word) > 1));
        $dense = array_values(array_diff($words, $plain));
        $rows = [];
        if ($plain !== [] && in_array($table, WordList::OF, true)) {
            $rows = $this->listed($table, $begin, $name, $plain, [$base['id'], ...$values]);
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
    private function listed(string $table, string $begin, string $name, array $words, array $values): array
    {
        $db = $this->project->db;
        if ($db->mysql) {
            $asked = implode(' ', array_map(fn ($word) => $word.'*', $words));
            $sql = $this->project->sql("{$begin} and match({$name}) against (? in boolean mode) order by match({$name}) against (? in boolean mode) desc limit ".self::WORDS);
            try {
                return $db->all($sql, [...$values, $asked, $asked]);
            } catch (DbError $error) {
                if (! WordList::make($this->project, $table)) {
                    throw $error;
                }

                return $db->all($sql, [...$values, $asked, $asked]);
            }
        }
        $asked = implode(' | ', array_map(fn ($word) => "'".str_replace("'", "''", $word)."':*", $words));

        return $db->all($this->project->sql("{$begin} and to_tsvector('simple', {$name}) @@ to_tsquery('simple', ?) order by ts_rank_cd(to_tsvector('simple', {$name}), to_tsquery('simple', ?)) desc limit ".self::WORDS), [...$values, $asked, $asked]);
    }
}
