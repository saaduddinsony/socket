<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Keys;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Settings;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Looks into one or more knowledge bases, and puts what it finds into a text for a model. Each look is kept. */
final class Context
{
    /** Of what did not fit, so much is kept to show */
    private const LEFT_OUT = 500;

    private Own $own;

    public function __construct(private Project $project, private Settings $settings, private Keys $keys)
    {
        $this->own = new Own($project);
    }

    /**
     * @param  list<array>  $bases  each with an id, and how to search it
     * @param  ?\Closure(list<array>):list<int>  $register  gives each item the number that an answer cites it by
     * @param  array<string,string>  $run  keys that came with a run
     * @param  ?\Closure():list<array>  $history  what was said before
     * @return array{formatted_context:string,retrieved_context:list<array>,metadata:array,errors:list<array>,status:string,items:list<array>}
     */
    public function look(string $question, array $bases, ?int $room = null, ?\Closure $register = null, array $run = [], ?\Closure $history = null): array
    {
        $room = max(1, $room ?? (int) $this->settings->get('KB_DEFAULT_MAX_CONTEXT_TOKENS'));
        $search = new Search($this->project, $this->settings, $this->keys);
        $items = $errors = $per = $about = [];
        $rows = [];
        $asked = Question::plain($question);
        foreach ($bases as $given) {
            $id = Uuid::normal($given['id'] ?? null);
            $rows[] = $row = ($id === null ? null : $this->own->one('ai.knowledge_bases', ['id' => $id]));
            // The question is written anew once, for all of them
            $asked->about === null && $row !== null && $asked = Question::of($question, Bases::opened($row)['retrieval_config'], $this->settings, $this->keys, $history, $run);
        }
        foreach ($bases as $at => $given) {
            $id = Uuid::normal($given['id'] ?? null);
            $failed = function (string $message, string $type) use (&$errors, $given) {
                $errors[] = ['type' => 'kb_retrieval_error', 'knowledge_base_id' => $given['id'] ?? null, 'message' => $message, 'error_type' => $type, 'timestamp' => Time::json(Time::now())];
            };
            $row = $rows[$at];
            if ($row === null) {
                $failed('Knowledge base not found: '.(is_scalar($given['id'] ?? null) ? $given['id'] : ''), 'ValueError');

                continue;
            }
            $row = Bases::opened($row);
            $how = $row['retrieval_config'];
            $about[$id] = ['kb_name' => $row['name'], 'indexing_strategy' => $row['indexing_config']['strategy'] ?? 'chunk_embed', 'chunk_size' => $row['indexing_config']['chunk_size'] ?? null, 'overlap' => $row['indexing_config']['overlap'] ?? null];
            $method = Search::method($row, is_string($given['retrieval_method'] ?? null) ? $given['retrieval_method'] : null);
            $found = [];
            $search->failed = null;
            try {
                $top = (int) ($given['top_k'] ?? $how['top_k'] ?? 0) ?: (int) $this->settings->get('KB_DEFAULT_TOP_K');
                $found = $search->in($row, $question, $top, $method, (float) ($given['similarity_threshold'] ?? 0), $given['source_ids'] ?? [], $run, is_array($given['filter_metadata'] ?? null) ? $given['filter_metadata'] : [], $asked);
            } catch (Nothing|Fail $error) {
                $failed($error->getMessage(), 'ValueError');
            } catch (LlmError $error) {
                $failed($error->getMessage(), 'ProviderError');
            }
            $ranker = $found[0]['meta']['reranker_config'] ?? null;
            if ($search->failed !== null) {
                $errors[] = ['type' => 'reranker_error', 'knowledge_base_id' => $id, 'message' => $search->failed.' The results are in the order of the first search.', 'error_type' => 'ProviderError', 'timestamp' => Time::json(Time::now())];
            }
            $per[$id] = ['method' => $method, 'ranker' => $ranker === null ? [] : ['reranker' => ['model' => $ranker['model'], 'config' => $ranker]]];
            array_push($items, ...$found);
        }
        usort($items, fn ($a, $b) => $b['score'] <=> $a['score']);
        $names = $items === [] ? [] : array_column($this->own->all('ai.sources', ['id' => array_values(array_unique(array_column($items, 'source_id')))]), 'name', 'id');
        foreach ($items as &$item) {
            $item['meta'] += ['source_name' => $names[$item['source_id']] ?? '', 'doc_name' => $names[$item['source_id']] ?? ''];
        }
        unset($item);
        $labels = $register !== null && $items !== [] ? $register($items) : array_map(fn ($at) => $at + 1, array_keys($items));
        [$text, $diagnostics] = self::written($items, $labels, $room);
        $in = array_flip($diagnostics['included_indices']);
        $shown = [];
        foreach ($items as $at => $item) {
            $fits = isset($in[$at]);
            $shown[] = [
                '_type' => ['full_document' => 'full_document', 'page_index' => 'page_index_node'][$about[$item['knowledge_base_id']]['indexing_strategy']] ?? 'text_embedding_chunk', 'id' => $item['id'],
                'text' => $fits || mb_strlen($item['text']) <= self::LEFT_OUT ? $item['text'] : mb_substr($item['text'], 0, self::LEFT_OUT)."\n\n[... truncated]",
                'score' => $item['score'], 'retrieval_score' => $item['meta']['hybrid_search_score'] ?? $item['meta'][($item['meta']['retrieval_method'] ?? '') === 'full_text' ? 'bm25_score' : 'vector_similarity_score'] ?? $item['score'], 'reranker_score' => $item['meta']['reranker_score'] ?? null, 'source_id' => $item['source_id'], 'source_name' => $item['meta']['source_name'], 'knowledge_base_id' => $item['knowledge_base_id'], 'meta' => $item['meta'], 'included_in_context' => $fits,
                'retrieval_method' => $item['meta']['retrieval_method'] ?? null, 'citation_key' => $labels[$at],
            ] + $about[$item['knowledge_base_id']];
        }
        $left = array_values(array_filter($shown, fn ($one) => ! $one['included_in_context']));
        if ($left !== []) {
            $errors[] = ['type' => 'context_truncation', 'items_dropped' => count($left), 'dropped_item_ids' => array_column($left, 'id'), 'dropped_items_by_kb' => array_count_values(array_column($left, 'knowledge_base_id')), 'reason' => "exceeded max_context_tokens ({$room})", 'token_limit' => $room, 'estimated_tokens_at_drop' => $diagnostics['estimated_tokens_used']];
        }
        $sum = fn (array $some) => array_sum(array_map(fn ($one) => Chunks::tokens($one['text']), $some));
        $words = Words::asked($question, 'english');
        $metadata = [
            'total_tokens_retrieved' => $sum($items), 'total_items_retrieved' => count($items), 'total_items_included' => $diagnostics['items_included'], 'total_items_dropped' => $diagnostics['items_dropped'],
            'token_limit' => $room, 'estimated_tokens_used' => $diagnostics['estimated_tokens_used'],
            'per_kb' => array_map(function ($id) use ($per, $shown, $sum) {
                $of = array_values(array_filter($shown, fn ($one) => $one['knowledge_base_id'] === $id));
                $fits = array_filter($of, fn ($one) => $one['included_in_context']);

                return ['knowledge_base_id' => $id, 'items_retrieved' => count($of), 'items_included' => count($fits), 'items_dropped' => count($of) - count($fits), 'estimated_tokens' => $sum($fits), 'item_ids' => array_column($of, 'id'), 'retrieval_method' => $per[$id]['method']] + $per[$id]['ranker'];
            }, array_keys($per)),
            'query_enrichment' => $asked->about ?? ['original_query' => $question, 'extracted_tokens' => $words, 'token_count' => count($words), 'method' => 'tokenization'],
        ];
        $only = array_filter($errors, fn ($one) => $one['type'] !== 'kb_retrieval_error') === [];

        return [
            'formatted_context' => $text, 'retrieved_context' => [['_type' => 'retrieval_diagnostics'] + $diagnostics, ...$shown], 'metadata' => $metadata, 'errors' => $errors,
            'status' => $items === [] && $errors !== [] && $only ? 'failed' : 'completed', 'items' => $items,
        ];
    }

    /** @return array{0:string,1:array} the text for the model, and what fitted into it */
    private static function written(array $items, array $labels, int $room): array
    {
        $groups = [];
        foreach ($items as $at => $item) {
            $groups[$item['source_id']][] = $at;
        }
        $parts = $in = $said = [];
        $used = 0;
        $full = false;
        foreach ($groups as $source => $of) {
            $lines = ['--- Document: "'.str_replace('"', "'", $items[$of[0]]['meta']['source_name']).'" ---'];
            $head = Chunks::tokens($lines[0]);
            foreach ($of as $at) {
                $item = $items[$at];
                $meta = $item['meta'];
                $about = array_filter([
                    ($meta['headers'] ?? []) === [] ? '' : 'Section: '.implode(' > ', $meta['headers']),
                    ($meta['pages'] ?? []) === [] ? '' : 'Page'.(count($meta['pages']) > 1 ? 's' : '').': '.implode(', ', $meta['pages']),
                    ...Details::lines($meta),
                ]);
                $text = trim($item['text']);
                $again = array_filter($said[$source] ?? [], fn ($one) => str_contains($one, $text)) !== [];
                $line = "  [{$labels[$at]}]".($about === [] ? '' : ' ['.implode(' | ', $about).']')."\n  ".($again ? '(content already shown above)' : $text);
                $cost = Chunks::tokens($line) + $head;
                if ($used + $cost > $room) {
                    $full = true;
                    break;
                }
                $lines[] = $line;
                $used += $cost;
                $head = 0;
                $in[] = $at;
                $said[$source][] = $text;
            }
            count($lines) > 1 && $parts[] = implode("\n\n", $lines);
            if ($full) {
                break;
            }
        }
        sort($in);

        return [implode("\n\n", $parts), ['total_items' => count($items), 'items_included' => count($in), 'items_dropped' => count($items) - count($in), 'token_limit' => $room, 'estimated_tokens_used' => $used, 'included_indices' => $in, 'format_mode' => 'grouped']];
    }

    /** @return string the id it is kept by */
    public function keep(string $question, array $bases, ?int $room, array $found, string $began): string
    {
        $this->own->insert('ai.context_handlers', [
            'id' => $id = Uuid::v4(), 'query' => $question, 'status' => $found['status'], 'knowledge_base_configs' => self::json($bases), 'max_context_tokens' => $room,
            'retrieved_context' => self::json(self::light($found['retrieved_context'])), 'metadata' => self::json($found['metadata']), 'errors' => self::json($found['errors']), 'formatted_context' => $found['formatted_context'],
            'created_at' => $began, 'completed_at' => Time::now(),
        ]);

        return $id;
    }

    /** Without the whole texts of documents, which stand in Storage already */
    public static function light(array $context): array
    {
        return array_map(function ($item) {
            if (($item['_type'] ?? '') !== 'full_document' || ! isset($item['meta']['full_text_path'])) {
                return $item;
            }
            $text = mb_strlen($item['text']) > self::LEFT_OUT ? mb_substr($item['text'], 0, self::LEFT_OUT)."\n\n[... full text in storage]" : $item['text'];

            return ['text' => $text] + $item + ['full_text_path' => $item['meta']['full_text_path']];
        }, $context);
    }

    // ------------------------------------------------------------------ /context-handlers

    public function answer(string $method, string $path, array $body, Request $request): ?Reply
    {
        if ($path === '' && $method === 'GET') {
            [$limit, $offset] = [\Socket\Core\Ai\Sessions::number($request, 'limit', 50, 1, 100), \Socket\Core\Ai\Sessions::number($request, 'offset', 0, 0, PHP_INT_MAX)];
            $rows = $this->project->db->all($this->project->sql("select id, query, status, knowledge_base_configs, max_context_tokens, metadata, errors, created_at, completed_at from {ai.context_handlers} order by created_at desc, id limit {$limit} offset {$offset}"));

            return Reply::json(['context_handlers' => array_map(self::shown(...), $rows), 'total' => (int) $this->project->db->value($this->project->sql('select count(*) from {ai.context_handlers}')), 'limit' => $limit, 'offset' => $offset]);
        }
        if ($path === '' && $method === 'POST') {
            $bad = fn (string $message) => throw new Fail(400, 'bad_request', $message);
            $question = $body['query'] ?? '';
            is_string($question) && trim($question) !== '' && mb_strlen($question) <= 20_000 || $bad('query is required');
            $bases = $body['knowledge_bases'] ?? [];
            is_array($bases) && array_is_list($bases) && $bases !== [] && array_filter($bases, fn ($one) => ! is_array($one) || ! isset($one['id'])) === [] || $bad('knowledge_bases is required and must not be empty');
            count($bases) <= 20 || $bad('knowledge_bases takes at most 20 entries');
            $bases = array_map(Bases::asked(...), $bases);
            $room = $body['max_context_tokens'] ?? (int) $this->settings->get('KB_DEFAULT_MAX_CONTEXT_TOKENS');
            is_int($room) && $room > 0 && $room <= 1_000_000 || $bad('max_context_tokens must be a whole number above 0');
            $began = Time::now();
            $found = $this->look($question, $bases, $room);
            $id = $this->keep($question, $bases, $room, $found, $began);

            return Reply::json(['id' => $id, 'query' => $question, 'status' => $found['status'], 'knowledge_base_configs' => $bases, 'max_context_tokens' => $room, 'formatted_context' => $found['formatted_context'], 'retrieved_context' => $found['retrieved_context'], 'metadata' => $found['metadata'], 'errors' => $found['errors']], 201);
        }
        if ($method === 'GET' && preg_match('#^/([^/]+)$#D', $path, $m)) {
            $id = Uuid::normal($m[1]);
            $row = $id === null ? null : $this->own->one('ai.context_handlers', ['id' => $id]);
            if ($row === null) {
                throw new Fail(404, 'not_found', 'Context handler not found');
            }
            $context = json_decode($row['retrieved_context'] ?? '[]', true) ?: [];
            foreach ($context as &$item) {
                if (isset($item['full_text_path'])) {
                    $item['text'] = (new Shelf($this->project))->read($item['full_text_path']) ?? $item['text'];
                    unset($item['full_text_path']);
                }
            }
            unset($item);

            return Reply::json(self::shown($row) + ['retrieved_context' => $context, 'formatted_context' => $row['formatted_context']]);
        }

        return null;
    }

    private static function shown(array $row): array
    {
        return ['id' => $row['id'], 'query' => $row['query'], 'status' => $row['status'], 'knowledge_base_configs' => json_decode($row['knowledge_base_configs']), 'max_context_tokens' => $row['max_context_tokens'] === null ? null : (int) $row['max_context_tokens'], 'metadata' => json_decode($row['metadata']), 'errors' => json_decode($row['errors']), 'created_at' => Time::json($row['created_at']), 'completed_at' => Time::json($row['completed_at'])];
    }

    private static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PRESERVE_ZERO_FRACTION);
    }
}
