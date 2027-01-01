<?php

namespace Socket\Core\Ai;

use Socket\Core\Ai\Knowledge\Bases;
use Socket\Core\Ai\Knowledge\Context;
use Socket\Core\Ai\Knowledge\Neighbours;
use Socket\Core\Ai\Knowledge\Search;
use Socket\Core\Ai\Knowledge\Shelf;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** What an app hands along for one run: a text, things that were found before, or knowledge bases to look into */
final class Given
{
    private const WAYS = ['knowledge_bases', 'context_handler_id', 'context_override', 'context_items'];

    /** What an entry of runtime_knowledge_bases may say. Anything else is a mistake that should not go unnoticed. */
    private const RUNTIME = ['id', 'top_k', 'retrieval_method', 'similarity_threshold', 'filter_metadata', 'source_ids', 'max_context_tokens', 'agent_ids', 'context_mode'];

    private Own $own;

    public function __construct(private Project $project, private Settings $settings, private Keys $keys)
    {
        $this->own = new Own($project);
    }

    private static function bad(string $message, int $status = 400): never
    {
        throw new Fail($status, $status === 404 ? 'not_found' : 'bad_request', $message);
    }

    /** Everything that can be wrong, before anything is looked up @return array what find() takes */
    public function check(array $body, bool $stream): array
    {
        $given = array_values(array_filter(self::WAYS, fn ($one) => ! empty($body[$one])));
        count($given) <= 1 || self::bad("Only one of 'knowledge_bases', 'context_handler_id', 'context_override', or 'context_items' may be provided");
        $way = $given[0] ?? '';
        $what = $body[$way] ?? null;
        switch ($way) {
            case 'context_override':
                is_string($what) || self::bad('context_override must be text');
                break;
            case 'context_handler_id':
                $id = is_string($what) ? Uuid::normal($what) : null;
                $id !== null && $this->own->one('ai.context_handlers', ['id' => $id]) !== null || self::bad('Context handler not found', 404);
                $what = $id;
                break;
            case 'knowledge_bases':
                is_array($what) && array_is_list($what) && count($what) <= 20 && array_filter($what, fn ($one) => ! is_array($one)) === [] || self::bad('knowledge_bases must be a list of at most 20 objects with an id');
                $what = array_map(fn ($one) => Bases::asked($one), $what);
                break;
            case 'context_items':
                is_array($what) && array_is_list($what) && count($what) <= 1000 || self::bad('context_items must be a list');
                foreach ($what as $one) {
                    is_string($one) || is_string($one['text'] ?? null) || (is_array($one) && Uuid::normal(is_string($one['item_id'] ?? null) ? $one['item_id'] : '') !== null) || self::bad('Each of context_items needs a text, or an item_id of something in a knowledge base');
                }
                break;
        }
        $runtime = $body['runtime_knowledge_bases'] ?? null;
        $runtime === null || $stream || self::bad("'runtime_knowledge_bases' requires the streaming endpoint: only an agent with a stream uses tools");

        return ['way' => $way, 'what' => $what, 'runtime' => $runtime === null ? [] : $this->runtime($runtime), 'cites' => (bool) ($body['citations_enabled'] ?? false)];
    }

    /** @return list<array> */
    public function runtime(mixed $given): array
    {
        is_array($given) && array_is_list($given) && $given !== [] || self::bad("'runtime_knowledge_bases' must be a non-empty list of objects");
        count($given) <= 10 || self::bad("'runtime_knowledge_bases' accepts at most 10 entries");
        $all = [];
        foreach ($given as $one) {
            is_array($one) && ! empty($one['id']) || self::bad("each 'runtime_knowledge_bases' entry must be an object with an 'id'");
            ($more = array_diff(array_keys($one), self::RUNTIME)) === [] || self::bad('unknown key(s) in runtime_knowledge_bases entry: '.implode(', ', $more));
            ! isset($one['agent_ids']) || self::bad("'agent_ids' is only accepted on orchestration runs");
            $one = Bases::asked($one);
            ! isset($all[$one['id']]) || self::bad("duplicate knowledge base id: {$one['id']}");
            $all[$one['id']] = $one;
        }
        $known = array_column($this->own->all('ai.knowledge_bases', ['id' => array_keys($all)]), 'id');
        ($missing = array_diff(array_keys($all), $known)) === [] || self::bad('unknown knowledge base id(s): '.implode(', ', $missing));
        foreach ($all as $id => $one) {
            if (isset($one['source_ids'])) {
                // One that is not in there would find nothing, and nobody would know why
                $in = array_column($this->own->all('ai.indexed_sources', ['knowledge_base_id' => $id, 'source_id' => $one['source_ids']]), 'source_id');
                ($missing = array_diff($one['source_ids'], $in)) === [] || self::bad("source id(s) not in knowledge base {$id}: ".implode(', ', $missing));
            }
        }

        return array_values($all);
    }

    /**
     * @param  array  $given  as check() made it
     * @param  array<string,string>  $keys  that came with the run
     * @param  ?\Closure():list<array>  $history  what was said before
     * @return array{text:string,items:list<array>,context:?list<array>,handler:?string}
     */
    public function find(array $given, string $question, int $room, array $keys, ?\Closure $history = null): array
    {
        $none = ['text' => '', 'items' => [], 'context' => null, 'handler' => null];
        $what = $given['what'];
        switch ($given['way']) {
            case 'context_override':
                return ['text' => $what, 'context' => [['_type' => 'retrieval_diagnostics', 'source' => 'manual_override']]] + $none;
            case 'context_handler_id':
                $row = $this->own->one('ai.context_handlers', ['id' => $what]);
                $context = json_decode($row['retrieved_context'] ?? '[]', true) ?: [];

                return ['text' => (string) ($row['formatted_context'] ?? ''), 'items' => self::things($context), 'context' => $context, 'handler' => $row['id'] ?? null];
            case 'knowledge_bases':
                $look = new Context($this->project, $this->settings, $this->keys);
                $began = Time::now();
                $found = $look->look($question, $what, $room, null, $keys, $history);

                return ['text' => $found['formatted_context'], 'items' => self::things($found['retrieved_context']), 'context' => Context::light($found['retrieved_context']), 'handler' => $look->keep($question, $what, $room, $found, $began)];
            case 'context_items':
                $items = $this->items($what);
                $parts = [];
                foreach ($items as $at => $item) {
                    $title = $item['title'] ?? $item['meta']['title'] ?? $item['source_name'] ?? $item['meta']['source_name'] ?? null;
                    $parts[] = '['.($at + 1).']'.(is_string($title) && $title !== '' ? " {$title}" : '')."\n{$item['text']}";
                }

                return ['text' => implode("\n\n", $parts), 'items' => $items, 'context' => [['_type' => 'retrieval_diagnostics', 'source' => 'context_items'], ...$items]] + $none;
        }

        return $none;
    }

    /** @return list<array> what was found, without the notes on how */
    public static function things(array $context): array
    {
        return array_values(array_filter($context, fn ($one) => is_array($one) && ($one['_type'] ?? '') !== 'retrieval_diagnostics'));
    }

    /** @return list<array> with the texts of those that were only named */
    private function items(array $given): array
    {
        $named = array_values(array_unique(array_filter(array_map(fn ($one) => is_array($one) && is_string($one['item_id'] ?? null) ? Uuid::normal($one['item_id']) : null, $given))));
        $known = [];
        if ($named !== []) {
            $rows = $this->own->all('ai.chunks', ['id' => $named]);
            foreach ($this->own->all('ai.full_documents', ['id' => $named]) as $row) {
                $rows[] = ['text' => (new Shelf($this->project))->read($row['full_text_path']) ?? $row['summary']] + $row;
            }
            foreach (['page_index', 'graph_index'] as $strategy) {
                foreach ($this->own->all("ai.{$strategy}_nodes", ['id' => $named]) as $row) {
                    $rows[] = ['text' => (new Neighbours($this->project))->text($strategy, $row), 'meta' => (string) json_encode(Neighbours::meta($row), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)] + $row;
                }
            }
            foreach ($this->own->all('ai.doc2json_documents', ['id' => $named]) as $row) {
                $rows[] = ['text' => Search::extracted($row)] + $row;
            }
            $names = $rows === [] ? [] : array_column($this->own->all('ai.sources', ['id' => array_values(array_unique(array_column($rows, 'source_id')))]), 'name', 'id');
            foreach ($rows as $row) {
                $known[$row['id']] = ['id' => $row['id'], 'text' => (string) $row['text'], 'source_id' => $row['source_id'], 'knowledge_base_id' => $row['knowledge_base_id'], 'meta' => json_decode($row['meta'] ?: '{}', true) ?: [], 'source_name' => $names[$row['source_id']] ?? ''];
            }
        }
        $items = [];
        foreach ($given as $one) {
            if (is_array($one) && ! empty($one['item_id'])) {
                // What was deleted meanwhile is left out
                isset($known[$id = Uuid::normal($one['item_id'])]) && $items[] = $known[$id];
            } else {
                $items[] = is_string($one) ? ['text' => $one, 'meta' => []] : ['text' => $one['text'], 'meta' => is_array($one['meta'] ?? null) ? $one['meta'] : []] + (is_string($one['title'] ?? null) ? ['title' => $one['title']] : []);
            }
        }

        return $items;
    }
}
