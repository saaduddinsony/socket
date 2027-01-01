<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Keys;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Models;
use Socket\Core\Ai\Settings;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** The knowledge bases of a project, at /api/knowledge-bases */
final class Bases
{
    private const LANGUAGES = ['arabic', 'armenian', 'basque', 'catalan', 'danish', 'dutch', 'english', 'finnish', 'french', 'german', 'greek', 'hindi', 'hungarian', 'indonesian', 'irish', 'italian', 'lithuanian', 'nepali', 'norwegian', 'portuguese', 'romanian', 'russian', 'serbian', 'simple', 'spanish', 'swedish', 'tamil', 'turkish', 'yiddish'];

    private Own $own;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
    }

    private static function bad(string $message, int $status = 400): never
    {
        throw new Fail($status, $status === 404 ? 'not_found' : 'bad_request', $message);
    }

    /** A row with its configs as arrays */
    public static function opened(array $row): array
    {
        foreach (['indexing_config', 'retrieval_config'] as $field) {
            $value = is_string($row[$field]) ? json_decode($row[$field], true) : $row[$field];
            $row[$field] = is_array($value) ? $value : [];
        }

        return $row;
    }

    /** @return array<string,array> the ways to index that are here, with what they start from */
    public static function strategies(Settings $settings): array
    {
        $labels = ['vector_search' => 'Vector search', 'full_text' => 'Full-text search', 'hybrid' => 'Hybrid (vector + full-text)'];
        $how = ['method' => 'hybrid', 'top_k' => 5, 'context_mode' => 'text', 'ts_language' => 'english'];
        $same = ['compatible_retrievers' => ['vector_search', 'full_text', 'hybrid'], 'retriever_labels' => $labels, 'default_retrieval_method' => 'hybrid', 'supports_reranker' => true];

        return [
            'chunk_embed' => ['label' => 'Chunk + Embed'] + $same + ['default_indexing_config' => ['strategy' => 'chunk_embed', 'chunk_size' => $settings->get('CHUNK_EMBED_DEFAULT_CHUNK_SIZE'), 'overlap' => $settings->get('CHUNK_EMBED_DEFAULT_OVERLAP'), 'embedding_model' => $settings->get('CHUNK_EMBED_EMBEDDING_MODEL')], 'default_retrieval_config' => $how],
            'page_index' => ['label' => 'PageIndex (tree-based)', 'compatible_retrievers' => ['tree_search'], 'retriever_labels' => ['tree_search' => 'Tree search (LLM reasoning)'], 'default_retrieval_method' => 'tree_search', 'supports_reranker' => false,
                'default_indexing_config' => ['strategy' => 'page_index', 'model' => $settings->get('PAGEINDEX_INDEXING_MODEL'), 'if_add_node_summary' => 'yes'], 'default_retrieval_config' => ['method' => 'tree_search', 'top_k' => 5, 'retrieval_model' => $settings->get('PAGEINDEX_RETRIEVAL_MODEL'), 'context_mode' => 'text']],
            'full_document' => ['label' => 'Full Document (document-level)'] + $same + ['default_indexing_config' => ['strategy' => 'full_document', 'summary_model' => $settings->get('FULLDOC_SUMMARY_MODEL'), 'embedding_model' => $settings->get('FULLDOC_EMBEDDING_MODEL')], 'default_retrieval_config' => $how],
            'graph_index' => ['label' => 'GraphIndex (graph-based)'] + $same + ['default_indexing_config' => ['strategy' => 'graph_index', 'model' => $settings->get('GRAPHINDEX_INDEXING_MODEL'), 'enrichment_model' => $settings->get('GRAPHINDEX_ENRICHMENT_MODEL'), 'embedding_model' => $settings->get('GRAPHINDEX_EMBEDDING_MODEL'), 'if_add_node_summary' => 'yes'], 'default_retrieval_config' => $how + ['graph_expansion' => Neighbours::USUAL]],
            'doc2json' => ['label' => 'Doc2JSON (structured extraction)'] + $same + ['default_indexing_config' => ['strategy' => 'doc2json', 'extraction_model' => $settings->get('DOC2JSON_EXTRACTION_MODEL'), 'embedding_model' => $settings->get('DOC2JSON_EMBEDDING_MODEL'), 'window_size' => $settings->get('DOC2JSON_DEFAULT_WINDOW_SIZE'), 'window_overlap' => $settings->get('DOC2JSON_DEFAULT_WINDOW_OVERLAP'), 'use_images' => false, 'json_schema' => new \stdClass], 'default_retrieval_config' => $how],
        ];
    }

    /** What the pages of the dashboard start from. It names only what this edition has. */
    public static function defaults(Settings $settings): array
    {
        return [
            'strategies' => self::strategies($settings), 'reranker' => ['default_model' => $settings->get('RERANKER_DEFAULT_MODEL'), 'candidate_count' => $settings->get('RERANKER_CANDIDATE_COUNT'), 'options' => Ranker::MODELS], 'query_enrichment' => ['model' => $settings->get('QUERY_ENRICHMENT_DEFAULT_MODEL')], 'enrichment' => ['model' => $settings->get('METADATA_ENRICHMENT_DEFAULT_MODEL'), 'max_tokens' => $settings->get('METADATA_ENRICHMENT_DEFAULT_MAX_TOKENS')],
            'hybrid_vector_weight' => $settings->get('HYBRID_DEFAULT_VECTOR_WEIGHT'),
            'extraction' => ['default_method' => $settings->get('EXTRACTION_DEFAULT_METHOD'), 'fallback_chain' => ['text', 'model'], 'options' => [
                ['value' => 'auto', 'label' => 'Auto (recommended)', 'description' => 'Socket reads the text by itself. Scanned pages and pictures go to the Vision Analysis Model, when it has a key.'],
                ['value' => 'text', 'label' => 'Text only', 'description' => 'Reads the text that a file holds, on this server. Costs nothing and sends nothing anywhere.'],
                ['value' => 'model', 'label' => 'Read by a model', 'description' => 'The Vision Analysis Model looks at every page. For scans, handwriting and difficult tables. Needs a provider key.'],
            ]],
        ];
    }

    /** What somebody says about one knowledge base to look into, or a refusal */
    public static function asked(array $given): array
    {
        $id = Uuid::normal($given['id'] ?? null) ?? self::bad('invalid knowledge base id: '.(is_scalar($given['id'] ?? null) ? mb_strcut((string) $given['id'], 0, 60) : ''));
        $some = ['id' => $id];
        if (($given['top_k'] ?? null) !== null) {
            is_int($given['top_k']) && $given['top_k'] >= 1 && $given['top_k'] <= 100 || self::bad("'top_k' must be an integer between 1 and 100");
            $some['top_k'] = $given['top_k'];
        }
        if (($given['retrieval_method'] ?? null) !== null) {
            in_array($given['retrieval_method'], Search::METHODS, true) || self::bad("'retrieval_method' must be one of: ".implode(', ', Search::METHODS));
            $some['retrieval_method'] = $given['retrieval_method'];
        }
        if (($given['similarity_threshold'] ?? null) !== null) {
            (is_int($given['similarity_threshold']) || is_float($given['similarity_threshold'])) && $given['similarity_threshold'] >= 0 && $given['similarity_threshold'] <= 1 || self::bad("'similarity_threshold' must be a number between 0 and 1");
            $some['similarity_threshold'] = $given['similarity_threshold'];
        }
        if (($given['filter_metadata'] ?? null) !== null) {
            is_array($given['filter_metadata']) && ($given['filter_metadata'] === [] || ! array_is_list($given['filter_metadata'])) || self::bad("'filter_metadata' must be an object");
            $given['filter_metadata'] === [] || $some['filter_metadata'] = $given['filter_metadata'];
        }
        if (($given['source_ids'] ?? null) !== null) {
            $some['source_ids'] = self::ids($given['source_ids'], 'source_ids');
        }
        if (($given['max_context_tokens'] ?? null) !== null) {
            is_int($given['max_context_tokens']) && $given['max_context_tokens'] >= 1000 && $given['max_context_tokens'] <= 128_000 || self::bad("'max_context_tokens' must be an integer between 1000 and 128000");
            $some['max_context_tokens'] = $given['max_context_tokens'];
        }
        in_array($given['context_mode'] ?? 'text', ['text', 'auto'], true) || self::bad("This edition gives agents the text of a document and no pictures: 'context_mode' must be text");

        return $some;
    }

    /** @return list<string> */
    private static function ids(mixed $given, string $name): array
    {
        is_array($given) && array_is_list($given) && $given !== [] && count($given) <= 1000 || self::bad("{$name} must be a non-empty list of ids");

        return array_values(array_unique(array_map(fn ($one) => Uuid::normal($one) ?? self::bad("{$name} holds something that is not an id"), $given)));
    }

    /** @param array<string,mixed> $raw with objects as objects */
    public function answer(string $method, string $path, array $body, array $raw, Request $request): ?Reply
    {
        if ($path === '') {
            return match ($method) {
                'GET' => $this->list($request),
                'POST' => $this->create($body, $raw),
                default => null,
            };
        }
        if (! preg_match('#^/([^/]+)(?:/([a-z-]+)(?:/([^/]+)(?:/([a-z0-9-]+))?)?)?$#D', $path, $m)) {
            return null;
        }
        $id = Uuid::normal($m[1]) ?? self::bad('Invalid knowledge base id', 404);
        $base = self::opened($this->own->one('ai.knowledge_bases', ['id' => $id]) ?? self::bad('Knowledge base not found', 404));
        [$part, $one, $what] = [$m[2] ?? '', $m[3] ?? '', $m[4] ?? ''];
        if ($part === 'enrichment') {
            return (new Details($this->project, $this->settings, new Keys($this->project)))->answer($id, "{$method} ".($m[3] ?? ''), $body, $request);
        }
        if ($part === 'graph-enrichment') {
            ($base['indexing_config']['strategy'] ?? '') === 'graph_index' || self::bad("Only a knowledge base that indexes by 'graph_index' has references between its sections");

            return match ("{$method} {$one}") {
                'POST run' => $this->again($base, $body),
                'GET errors' => Reply::json((object) array_map(fn ($row) => ['total' => (int) $row['total'], 'failed' => (int) $row['failed']], array_column($this->project->db->all($this->project->sql('select indexed_source_id, count(*) as total, count(enrichment_error) as failed from {ai.graph_index_nodes} where knowledge_base_id = ? group by indexed_source_id'), [$id]), null, 'indexed_source_id'))),
                default => null,
            };
        }
        if ($one !== '') {
            $one = Uuid::normal($one) ?? self::bad('Invalid indexed source id', 404);
            $indexed = $this->own->one('ai.indexed_sources', ['id' => $one, 'knowledge_base_id' => $id]) ?? self::bad('Indexed source not found', 404);

            return match ("{$method} {$part} {$what}") {
                'POST sources cancel' => $this->cancel($indexed),
                'DELETE sources ' => $this->take($indexed),
                'GET indexed-sources chunks' => $this->chunks($indexed, $request),
                'GET indexed-sources full-document' => $this->document($indexed),
                'GET indexed-sources page-index-nodes', 'GET indexed-sources graph-index-nodes' => $this->nodes(strtr(substr($what, 0, -6), '-', '_'), $indexed),
                'GET indexed-sources page-index-toc', 'GET indexed-sources graph-index-toc' => $this->toc(strtr(substr($what, 0, -4), '-', '_'), $indexed),
                'GET indexed-sources doc2json-document' => $this->taken($indexed),
                default => null,
            };
        }

        return match ("{$method} {$part}") {
            'GET ' => Reply::json($this->one($base)),
            'PATCH ', 'PUT ' => $this->change($base, $body, $raw),
            'DELETE ' => $this->remove($base),
            'GET sources' => $this->sources($base, $request),
            'POST sources' => $this->add($base, $body),
            'GET available-sources' => $this->available($base, $request),
            'POST reindex' => $this->reindex($base, $body),
            'POST items' => $this->items($base, $body),
            'POST search' => $this->search($base, $body),
            default => null,
        };
    }

    private static function shown(array $row): array
    {
        return ['id' => $row['id'], 'name' => $row['name'], 'description' => $row['description'], 'indexing_config' => (object) $row['indexing_config'], 'retrieval_config' => (object) $row['retrieval_config'], 'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at'])];
    }

    private function list(Request $request): Reply
    {
        $asked = Lists::asked($request, ['created_at', 'name', 'updated_at']);
        [$where, $values] = $asked['like'] === null ? ['', []] : [" where lower(name) like ? escape '!'", [$asked['like']]];
        $db = $this->project->db;
        $rows = $db->all($this->project->sql("select * from {ai.knowledge_bases}{$where} order by {$asked['order']}, id limit {$asked['limit']} offset {$asked['offset']}"), $values);
        $counts = $this->counts(array_column($rows, 'id'));
        $chunks = [];
        if ($rows !== []) {
            $marks = implode(', ', array_fill(0, count($rows), '?'));
            $chunks = array_column($db->all($this->project->sql("select knowledge_base_id, count(*) as many from {ai.chunks} where knowledge_base_id in ({$marks}) group by knowledge_base_id"), array_column($rows, 'id')), 'many', 'knowledge_base_id');
        }

        $details = (new Details($this->project, $this->settings, new Keys($this->project)))->overview(array_column($rows, 'id'));

        return Reply::json(['knowledge_bases' => array_map(fn ($row) => self::shown(self::opened($row)) + ['source_counts' => $counts[$row['id']], 'chunk_count' => (int) ($chunks[$row['id']] ?? 0)] + ($details[$row['id']] ?? ['enrichment_status' => 'none', 'enrichment_progress' => null]), $rows),
            'total' => (int) $db->value($this->project->sql("select count(*) from {ai.knowledge_bases}{$where}"), $values), 'limit' => $asked['limit'], 'offset' => $asked['offset']]);
    }

    /** @return array<string,array<string,int>> of each knowledge base, how many of its documents are in which state */
    private function counts(array $ids): array
    {
        $counts = array_fill_keys($ids, ['indexed' => 0, 'failed' => 0, 'pending' => 0, 'indexing' => 0, 'cancelled' => 0, 'total' => 0]);
        if ($ids !== []) {
            $marks = implode(', ', array_fill(0, count($ids), '?'));
            foreach ($this->project->db->all($this->project->sql("select knowledge_base_id, index_status, count(*) as many from {ai.indexed_sources} where knowledge_base_id in ({$marks}) group by knowledge_base_id, index_status"), $ids) as $row) {
                $counts[$row['knowledge_base_id']][$row['index_status']] = (int) $row['many'];
                $counts[$row['knowledge_base_id']]['total'] += (int) $row['many'];
                in_array($row['index_status'], ['pending', 'indexing'], true) && $this->project->studying = true;
            }
        }

        return $counts;
    }

    private function one(array $base): array
    {
        $drift = 'none';
        foreach ($this->project->db->column($this->project->sql("select indexing_config_snapshot from {ai.indexed_sources} where knowledge_base_id = ? and index_status not in ('pending', 'indexing') and indexing_config_snapshot is not null"), [$base['id']]) as $was) {
            // The order in which the fields stand means nothing
            json_decode($was, true) == $base['indexing_config'] || $drift = 'full';
        }

        return self::shown($base) + ['source_counts' => $this->counts([$base['id']])[$base['id']], 'drift' => $drift];
    }

    // ------------------------------------------------------------------ how it is set up

    private function indexing(mixed $given): array
    {
        is_array($given) && ($given === [] || ! array_is_list($given)) || self::bad('indexing_config must be an object');
        $strategy = $given['strategy'] ?? 'chunk_embed';
        $known = self::strategies($this->settings);
        is_string($strategy) && isset($known[$strategy]) || self::bad('Unknown strategy. Available strategies: '.implode(', ', array_keys($known)));
        $config = $given + $known[$strategy]['default_indexing_config'];
        if ($strategy === 'chunk_embed') {
            is_int($config['chunk_size']) && $config['chunk_size'] >= 50 && $config['chunk_size'] <= 7000 || self::bad('chunk_size must be a whole number from 50 to 7000 tokens');
            is_int($config['overlap']) && $config['overlap'] >= 0 && $config['overlap'] <= $config['chunk_size'] / 2 || self::bad('overlap must be a whole number from 0 to half of chunk_size');
        }
        foreach (['full_document' => ['summary_model'], 'page_index' => ['model'], 'graph_index' => ['model', 'enrichment_model'], 'doc2json' => ['extraction_model']][$strategy] ?? [] as $name) {
            is_string($config[$name]) || self::bad("{$name} must be the name of a model");
            Models::of($config[$name]);
        }
        foreach (['reasoning_effort', 'enrichment_reasoning_effort'] as $name) {
            $effort = $config[$name] ?? null;
            $effort === null || in_array($effort, Asking::EFFORTS, true) || self::bad("{$name} must be one of: ".implode(', ', Asking::EFFORTS));
        }
        foreach (['summary_token_threshold' => [100, 50_000], 'max_token_num_each_node' => [1000, 128_000]] as $name => [$least, $most]) {
            $value = $config[$name] ?? $least;
            is_int($value) && $value >= $least && $value <= $most || self::bad("{$name} must be a whole number from {$least} to {$most}");
        }
        if ($strategy === 'doc2json') {
            ($config['use_images'] ?? false) && self::bad('This edition reads the text of a document and no pictures of its pages: leave use_images out');
            is_int($config['window_size']) && $config['window_size'] >= 500 && $config['window_size'] <= 50_000 || self::bad('window_size must be a whole number from 500 to 50000 tokens');
            is_int($config['window_overlap']) && $config['window_overlap'] >= 0 && $config['window_overlap'] <= min(5000, $config['window_size'] / 2) || self::bad('window_overlap must be a whole number from 0 to half of window_size, and at most 5000');
            Shape::of($config['json_schema']);
        }
        if (Kinds::of(['strategy' => $strategy])['embedding'] !== null) {
            is_string($config['embedding_model']) || self::bad('embedding_model must be the name of a model');
            ($wrong = Vectors::wrong($config['embedding_model'])) === null || self::bad($wrong);
        }
        strlen((string) json_encode($config)) <= 50_000 || self::bad('indexing_config is too large');

        return ['strategy' => $strategy] + $config;
    }

    private function retrieval(mixed $given, array $indexing): array
    {
        is_array($given) && ($given === [] || ! array_is_list($given)) || self::bad('retrieval_config must be an object');
        $methods = Kinds::methods($indexing);
        in_array($given['method'] ?? $methods[0], $methods, true) || self::bad('retrieval_config.method must be one of: '.implode(', ', $methods));
        $top = $given['top_k'] ?? 5;
        is_int($top) && $top >= 1 && $top <= 100 || self::bad('retrieval_config.top_k must be a whole number from 1 to 100');
        foreach (['min_per_source', 'max_per_source'] as $name) {
            $value = $given[$name] ?? 0;
            is_int($value) && $value >= 0 && $value <= 100 || self::bad("retrieval_config.{$name} must be a whole number from 0 to 100");
        }
        $weight = $given['vector_weight'] ?? 0.5;
        (is_int($weight) || is_float($weight)) && $weight >= 0 && $weight <= 1 || self::bad('retrieval_config.vector_weight must be a number from 0 to 1');
        in_array($given['ts_language'] ?? 'english', self::LANGUAGES, true) || self::bad('retrieval_config.ts_language must be one of: '.implode(', ', self::LANGUAGES));
        in_array($given['context_mode'] ?? 'text', ['text', 'auto'], true) || self::bad('This edition gives agents the text of a document and no pictures: retrieval_config.context_mode must be text');
        $ranker = $given['reranker'] ?? [];
        is_array($ranker) || self::bad('retrieval_config.reranker must be an object');
        if (($ranker['enabled'] ?? true) === false || ($ranker['model'] ?? '') === '') {
            unset($given['reranker']);
        } else {
            is_string($ranker['model']) || self::bad('retrieval_config.reranker.model must be the name of a model');
            ($wrong = Ranker::wrong($ranker['model'])) === null || self::bad($wrong);
            isset($ranker['api_key']) || isset($ranker['api_base']) ? self::bad('The key of a reranker belongs in the AI settings, where it is kept sealed: leave api_key and api_base out') : null;
            $many = $ranker['candidate_count'] ?? 20;
            is_int($many) && $many >= 1 && $many <= Search::MOST || self::bad('retrieval_config.reranker.candidate_count must be a whole number from 1 to '.Search::MOST);
        }
        $question = $given['query_enrichment'] ?? [];
        is_array($question) || self::bad('retrieval_config.query_enrichment must be an object');
        if ($question !== [] && ($question['enabled'] ?? false) !== true) {
            unset($given['query_enrichment']);
        } elseif (($question['model'] ?? null) !== null && $question['model'] !== '') {
            is_string($question['model']) || self::bad('retrieval_config.query_enrichment.model must be the name of a model');
            Models::of($question['model']);
        }
        if (($given['retrieval_model'] ?? '') !== '') {
            is_string($given['retrieval_model']) || self::bad('retrieval_config.retrieval_model must be the name of a model');
            Models::of($given['retrieval_model']);
        }
        $around = $given['graph_expansion'] ?? [];
        is_array($around) || self::bad('retrieval_config.graph_expansion must be an object');
        foreach (Neighbours::MOST as $name => $most) {
            $many = $around[$name] ?? 0;
            is_int($many) && $many >= 0 && $many <= $most || self::bad("retrieval_config.graph_expansion.{$name} must be a whole number from 0 to {$most}");
        }
        foreach (['include_children', 'include_doc_toc'] as $name) {
            is_bool($around[$name] ?? false) || self::bad("retrieval_config.graph_expansion.{$name} must be true or false");
        }
        strlen((string) json_encode($given)) <= 50_000 || self::bad('retrieval_config is too large');

        return $given;
    }

    private function create(array $body, array $raw): Reply
    {
        $name = Lists::text($body['name'] ?? null, 'name', 255, false) ?? self::bad('Name is required');
        $about = Lists::text($body['description'] ?? null, 'description', 20_000, false);
        $indexing = $this->indexing($body['indexing_config'] ?? []);
        $retrieval = $this->retrieval($body['retrieval_config'] ?? self::strategies($this->settings)[$indexing['strategy']]['default_retrieval_config'], $indexing);
        $this->own->insert('ai.knowledge_bases', ['id' => $id = Uuid::v4(), 'name' => $name, 'description' => $about, 'indexing_config' => self::json($indexing), 'retrieval_config' => self::json((object) $retrieval), 'created_at' => Time::now(), 'updated_at' => Time::now()]);

        return Reply::json(['id' => $id, 'name' => $name, 'description' => $about, 'indexing_config' => $indexing, 'retrieval_config' => (object) $retrieval], 201);
    }

    private function change(array $base, array $body, array $raw): Reply
    {
        $set = [];
        array_key_exists('name', $body) && $set['name'] = Lists::text($body['name'], 'name', 255);
        array_key_exists('description', $body) && $set['description'] = Lists::text($body['description'], 'description', 20_000, false);
        $indexing = $base['indexing_config'];
        array_key_exists('indexing_config', $body) && $set['indexing_config'] = self::json($indexing = $this->indexing($body['indexing_config']));
        if (array_key_exists('retrieval_config', $body)) {
            $set['retrieval_config'] = self::json((object) $this->retrieval($body['retrieval_config'], $indexing));
        } elseif (! in_array(Search::method($base), $methods = Kinds::methods($indexing), true)) {
            // What is set there does not go with the new way to index
            $set['retrieval_config'] = self::json((object) (['method' => $methods[0]] + $base['retrieval_config']));
        }
        $set !== [] || self::bad('No valid fields to update');
        $this->own->update('ai.knowledge_bases', ['id' => $base['id']], $set + ['updated_at' => Time::now()]);

        return Reply::json($this->one(self::opened($this->own->one('ai.knowledge_bases', ['id' => $base['id']]))));
    }

    private function remove(array $base): Reply
    {
        $names = $this->project->db->column($this->project->sql('select a.name from {ai.agent_knowledge_bases} k join {ai.agents} a on a.id = k.agent_id where k.knowledge_base_id = ? order by a.name'), [$base['id']]);
        $this->own->delete('ai.knowledge_bases', ['id' => $base['id']]);

        return Reply::json(['message' => 'Knowledge base deleted'] + ($names === [] ? [] : ['warning' => 'This KB was referenced by '.count($names).' agent(s): '.implode(', ', $names).'. Those agents may fail to retrieve context.']));
    }

    // ------------------------------------------------------------------ the documents in it

    private function sources(array $base, Request $request): Reply
    {
        $asked = Lists::asked($request, ['name', 'created_at'], 200);
        $where = 'i.knowledge_base_id = ?';
        $values = [$base['id']];
        if (($status = $request->param('status') ?? '') !== '') {
            $where .= ' and i.index_status = ?';
            $values[] = $status;
        }
        if ($asked['like'] !== null) {
            $where .= " and lower(s.name) like ? escape '!'";
            $values[] = $asked['like'];
        }
        // What failed comes first, unless somebody wants another order
        $order = ($request->param('sort') ?? '') === '' ? "case when i.index_status = 'failed' then 0 else 1 end, s.created_at desc" : "s.{$asked['order']}";
        $from = "from {ai.indexed_sources} i join {ai.sources} s on s.id = i.source_id where {$where}";
        $rows = $this->project->db->all($this->project->sql("select i.*, s.name as source_name, s.file_type, s.created_at as source_created_at {$from} order by {$order}, s.id limit {$asked['limit']} offset {$asked['offset']}"), $values);
        $this->project->studying = array_filter($rows, fn ($row) => in_array($row['index_status'], ['pending', 'indexing'], true)) !== [];

        return Reply::json(['items' => array_map(fn ($row) => ['id' => $row['id'], 'source_id' => $row['source_id'], 'index_status' => $row['index_status'], 'indexed_at' => Time::json($row['indexed_at']), 'stats' => (object) array_diff_key(json_decode($row['stats'] ?: '{}', true) ?: [], ['task' => 1, 'cost' => 1, 'making' => 1]), 'error_message' => $row['error_message'], 'source_name' => $row['source_name'], 'file_type' => $row['file_type'], 'source_created_at' => Time::json($row['source_created_at'])], $rows),
            'total' => (int) $this->project->db->value($this->project->sql("select count(*) {$from}"), $values), 'limit' => $asked['limit'], 'offset' => $asked['offset']]);
    }

    private function add(array $base, array $body): Reply
    {
        isset($body['source_id']) || self::bad('source_id is required');
        $id = Uuid::normal($body['source_id']);
        $source = ($id === null ? null : $this->own->one('ai.sources', ['id' => $id])) ?? self::bad('Source not found', 404);
        $source['extraction_status'] === 'extracted' || self::bad("Source must be extracted first (status: {$source['extraction_status']})");
        $match = ['knowledge_base_id' => $base['id'], 'source_id' => $source['id']];
        $wait = ['index_status' => 'pending', 'error_message' => null, 'attempts' => 0, 'alive_at' => null, 'task_id' => $task = Uuid::v4()];
        if ($this->own->update('ai.indexed_sources', $match, $wait) === 0) {
            try {
                $this->own->insert('ai.indexed_sources', ['id' => Uuid::v4()] + $match + $wait + ['created_at' => Time::now()]);
            } catch (DbError $error) {
                // Added twice at the same moment
                $this->own->update('ai.indexed_sources', $match, $wait) > 0 || throw $error;
            }
        }
        $this->project->studying = true;

        return Reply::json(['id' => $this->own->one('ai.indexed_sources', $match)['id'], 'knowledge_base_id' => $base['id'], 'source_id' => $source['id'], 'source_name' => $source['name'], 'index_status' => 'pending', 'task_id' => $task], 201);
    }

    private function cancel(array $indexed): Reply
    {
        $done = $this->own->update('ai.indexed_sources', ['id' => $indexed['id'], 'index_status' => ['pending', 'indexing']], ['index_status' => 'cancelled', 'error_message' => 'Cancelled by user']);
        $done > 0 || self::bad("Cannot cancel indexing with status '{$indexed['index_status']}'", 409);

        return Reply::json(['message' => 'Indexing cancelled']);
    }

    private function take(array $indexed): Reply
    {
        $this->own->delete('ai.indexed_sources', ['id' => $indexed['id']]);

        return Reply::json(['message' => 'Source removed from knowledge base', 'deleted_indexed_source_id' => $indexed['id'], 'kb_id' => $indexed['knowledge_base_id']]);
    }

    private function available(array $base, Request $request): Reply
    {
        $asked = Lists::asked($request, ['created_at', 'name'], 200);
        $where = "s.extraction_status = 'extracted' and not exists (select 1 from {ai.indexed_sources} i where i.source_id = s.id and i.knowledge_base_id = ?)".($asked['like'] === null ? '' : " and lower(s.name) like ? escape '!'");
        $values = [$base['id'], ...($asked['like'] === null ? [] : [$asked['like']])];
        $rows = $this->project->db->all($this->project->sql("select s.* from {ai.sources} s where {$where} order by s.{$asked['order']}, s.id limit {$asked['limit']} offset {$asked['offset']}"), $values);

        return Reply::json(['sources' => array_map(fn ($row) => array_intersect_key(Sources::shown($row), array_flip(['id', 'name', 'file_type', 'storage_path', 'extraction_status', 'derivatives', 'metadata'])), $rows),
            'total' => (int) $this->project->db->value($this->project->sql("select count(*) from {ai.sources} s where {$where}"), $values), 'limit' => $asked['limit'], 'offset' => $asked['offset']]);
    }

    private function reindex(array $base, array $body): Reply
    {
        $match = ['knowledge_base_id' => $base['id']];
        $scope = 'all';
        if (! empty($body['indexed_source_ids'])) {
            $match['id'] = self::ids($body['indexed_source_ids'], 'indexed_source_ids');
            $scope = 'selected';
        } elseif (! empty($body['failed_only'])) {
            $match['index_status'] = 'failed';
            $scope = 'failed_only';
        }
        $rows = $this->own->all('ai.indexed_sources', $match);
        if ($rows === [] && $scope === 'selected') {
            self::bad('No matching indexed_sources for the supplied ids', 404);
        }
        if ($rows === [] && $scope === 'failed_only') {
            return Reply::json(['status' => 'noop', 'knowledge_base_id' => $base['id'], 'count' => 0, 'scope' => $scope, 'message' => 'No failed indexed_sources to retry.']);
        }
        $tasks = [];
        foreach ($rows as $row) {
            $this->own->update('ai.indexed_sources', ['id' => $row['id']], ['index_status' => 'pending', 'error_message' => null, 'attempts' => 0, 'alive_at' => null, 'task_id' => $tasks[] = Uuid::v4()]);
        }
        $this->project->studying = true;

        return Reply::json(['status' => 'started', 'knowledge_base_id' => $base['id'], 'count' => count($tasks), 'scope' => $scope] + ($scope === 'all' ? ['task_id' => $tasks[0] ?? null] : ['task_ids' => $tasks]));
    }

    // ------------------------------------------------------------------ what it holds, and what it finds

    private function items(array $base, array $body): Reply
    {
        $ids = self::ids($body['source_ids'] ?? null, 'source_ids');
        foreach (['limit' => 1000, 'offset' => 0] as $name => $usual) {
            $value = $body[$name] ?? $usual;
            is_int($value) || (is_string($value) && preg_match('/^\d{1,9}$/D', $value)) || self::bad('limit and offset must be integers');
            $$name = max(0, min($name === 'limit' ? 10_000 : PHP_INT_MAX, (int) $value));
        }
        $strategy = Kinds::name($base['indexing_config']);
        ['table' => $table, 'words' => $text, 'toc' => $toc] = Kinds::of($base['indexing_config']);
        [$more, $order] = match ($strategy) {
            'chunk_embed' => [['chunk_index', 'start_char', 'end_char', 'tokens'], 'chunk_index, id'],
            'full_document' => [['full_text_path'], 'created_at, id'],
            'doc2json' => [['extracted_json'], 'created_at, id'],
            default => [['node_id', 'title', 'depth', 'parent_node_id'], 'node_id, id'],
        };
        $where = 'knowledge_base_id = ? and source_id in ('.implode(', ', array_fill(0, count($ids), '?')).')';
        $rows = $this->project->db->all($this->project->sql("select * from {ai.{$table}} where {$where} order by source_id, {$order} limit {$limit} offset {$offset}"), [$base['id'], ...$ids]);

        return Reply::json(['items' => array_map(fn ($row) => ['id' => $row['id'], 'source_id' => $row['source_id'], 'text' => $row[$text], 'meta' => $toc === null ? json_decode($row['meta'] ?: '{}') : self::about($row)] + array_map(fn ($name) => match ($name) {
            'extracted_json' => json_decode($row[$name]), 'chunk_index', 'start_char', 'end_char', 'tokens', 'depth' => (int) $row[$name], default => $row[$name]
        }, array_combine($more, $more)), $rows),
            'total' => (int) $this->project->db->value($this->project->sql("select count(*) from {ai.{$table}} where {$where}"), [$base['id'], ...$ids]), 'strategy' => $strategy, 'source_ids' => $ids]);
    }

    private function search(array $base, array $body): Reply
    {
        $question = Lists::text($body['query'] ?? null, 'query', 20_000, false) ?? self::bad('query is required');
        $asked = self::asked(['id' => $base['id'], 'top_k' => $body['top_k'] ?? 5] + $body);
        $keys = new Keys($this->project);
        $search = new Search($this->project, $this->settings, $keys);
        $again = Question::of($question, $base['retrieval_config'], $this->settings, $keys);
        try {
            $found = $search->in($base, $question, $asked['top_k'], $asked['retrieval_method'] ?? null, (float) ($asked['similarity_threshold'] ?? 0), $asked['source_ids'] ?? [], [], $asked['filter_metadata'] ?? [], $again);
        } catch (Nothing $nothing) {
            self::bad($nothing->getMessage());
        } catch (LlmError $error) {
            throw new Fail(502, 'provider_error', $error->getMessage());
        }

        return Reply::json(['results' => array_map(fn ($one) => ['chunk_id' => $one['id'], 'text' => $one['text'], 'score' => $one['score'], 'source_id' => $one['source_id'], 'meta' => $one['meta']], $found), 'query' => $question, 'retrieval_method' => $body['retrieval_method'] ?? 'auto', 'total_results' => count($found)] + ($again->about === null ? [] : ['query_enrichment' => $again->about]) + ($search->failed === null ? [] : ['warning' => $search->failed]));
    }

    private function chunks(array $indexed, Request $request): Reply
    {
        $asked = Lists::asked($request, ['created_at'], 200);
        $limit = (int) \Socket\Core\Ai\Sessions::number($request, 'limit', 10, 1, 200);
        $rows = $this->project->db->all($this->project->sql("select * from {ai.chunks} where indexed_source_id = ? order by chunk_index, id limit {$limit} offset {$asked['offset']}"), [$indexed['id']]);

        return Reply::json(['chunks' => array_map(fn ($row) => ['id' => $row['id'], 'indexed_source_id' => $row['indexed_source_id'], 'text' => $row['text'], 'chunk_index' => (int) $row['chunk_index'], 'start_char' => (int) $row['start_char'], 'end_char' => (int) $row['end_char'], 'tokens' => (int) $row['tokens'], 'meta' => json_decode($row['meta'] ?: '{}')], $rows),
            'total' => (int) $this->project->db->value($this->project->sql('select count(*) from {ai.chunks} where indexed_source_id = ?'), [$indexed['id']]), 'limit' => $limit, 'offset' => $asked['offset']]);
    }

    private function document(array $indexed): Reply
    {
        $row = $this->own->one('ai.full_documents', ['indexed_source_id' => $indexed['id']]);

        return Reply::json(['document' => $row === null ? null : ['id' => $row['id'], 'source_id' => $row['source_id'], 'summary' => $row['summary'], 'summary_model' => $row['summary_model'], 'summary_tokens' => (int) $row['summary_tokens'], 'full_text_tokens' => (int) $row['full_text_tokens'], 'meta' => json_decode($row['meta'] ?: '{}')]]);
    }

    /** What is known of a section besides its text */
    private static function about(array $row): array
    {
        return array_diff_key(Neighbours::meta($row), ['node_id' => 1, 'toc_id' => 1, 'title' => 1, 'parent_node_id' => 1]) + ['summary' => $row['summary'], 'tokens' => (int) $row['tokens']] + (isset($row['enrichment_error']) ? ['enrichment_error' => $row['enrichment_error']] : []);
    }

    private function nodes(string $strategy, array $indexed): Reply
    {
        $rows = $this->project->db->all($this->project->sql("select * from {ai.{$strategy}_nodes} where indexed_source_id = ? order by node_id"), [$indexed['id']]);

        return Reply::json(['nodes' => array_map(fn ($row) => array_intersect_key($row, array_flip(['id', 'toc_id', 'indexed_source_id', 'knowledge_base_id', 'source_id', 'node_id', 'title', 'parent_node_id', 'text'])) + ['depth' => (int) $row['depth'], 'line_num' => $row['line_num'] === null ? null : (int) $row['line_num'], 'meta' => self::about($row), 'created_at' => Time::json($row['created_at'])], $rows)]);
    }

    private function toc(string $strategy, array $indexed): Reply
    {
        $row = $this->own->one("ai.{$strategy}_toc", ['indexed_source_id' => $indexed['id']]);

        return Reply::json(['toc' => $row === null ? null : ['id' => $row['id'], 'source_id' => $row['source_id'], 'doc_name' => $row['doc_name'], 'doc_description' => $row['doc_description'], 'structure' => json_decode($row['structure'])]]);
    }

    private function taken(array $indexed): Reply
    {
        $row = $this->own->one('ai.doc2json_documents', ['indexed_source_id' => $indexed['id']]);
        if ($row === null) {
            return Reply::json(['document' => null, 'source_derivatives' => null]);
        }
        $source = $this->own->one('ai.sources', ['id' => $row['source_id']]);

        return Reply::json(['document' => ['id' => $row['id'], 'source_id' => $row['source_id'], 'summary' => $row['summary'], 'extracted_json' => json_decode($row['extracted_json']), 'json_schema' => json_decode($row['json_schema']), 'window_summaries' => json_decode($row['window_summaries']), 'extraction_model' => $row['extraction_model']]
            + array_map(fn ($name) => (int) $row[$name], ['summary_tokens' => 'summary_tokens', 'input_tokens' => 'input_tokens', 'window_size' => 'window_size', 'window_overlap' => 'window_overlap', 'window_count' => 'window_count']) + ['meta' => json_decode($row['meta'] ?: '{}')],
            'source_derivatives' => $source === null ? null : json_decode($source['derivatives'] ?: '{}')]);
    }

    /** Lets a model look again for what the sections refer to, without making the sections anew */
    private function again(array $base, array $body): Reply
    {
        $failed = ($body['retry_failed'] ?? false) === true;
        $match = ['knowledge_base_id' => $base['id'], 'index_status' => 'indexed'];
        ($body['indexed_source_id'] ?? null) === null || $match['id'] = Uuid::normal($body['indexed_source_id']) ?? self::bad('Invalid indexed source id');
        $rows = $this->own->all('ai.indexed_sources', $match);
        $task = Uuid::v4();
        $this->project->db->transaction(function () use ($rows, $failed, $task) {
            foreach ($rows as $row) {
                $this->project->db->run($this->project->sql('update {ai.graph_index_nodes} set referenced_nodes = null, enrichment_error = null where indexed_source_id = ?'.($failed ? ' and enrichment_error is not null' : '')), [$row['id']]);
                // The stats name the task, so that the work goes on from the sections that are there
                $this->own->update('ai.indexed_sources', ['id' => $row['id'], 'index_status' => 'indexed'], ['index_status' => 'pending', 'error_message' => null, 'attempts' => 0, 'alive_at' => null, 'task_id' => $task, 'stats' => self::json(['task' => $task, 'cost' => 0] + (json_decode($row['stats'] ?: '{}', true) ?: []))]);
            }
        });
        $rows === [] || $this->project->studying = true;

        return Reply::json(['status' => 'started', 'task_id' => $task, 'knowledge_base_id' => $base['id'], 'retry_failed' => $failed]);
    }

    private static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PRESERVE_ZERO_FRACTION);
    }
}
