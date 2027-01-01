<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Project;
use Socket\Core\Support\Uuid;

/** Numbers everything that a run may cite, and turns the [n] marks of its answer into what they point at */
final class Citations
{
    private const EXCERPT = 300;

    /** So many answers back a conversation keeps its citations, and so many of them */
    private const RUNS = 5;

    private const UNITS = 30;

    /** How much of a result that is cited as a whole is kept */
    private const RAW = 20_000;

    /** A mark, but not where code is quoted */
    private const MARK = '/```.*?(?:```|$)(*SKIP)(*FAIL)|`[^`\n]*`(*SKIP)(*FAIL)|\[(\d{1,6})\]/s';

    private const TOLD = 'When referencing the provided context, include citations in brackets like [1], [2]. Each citation should be in its own brackets — use [1][2], not [1, 2]. If no specific context is referenced, do not include a citation. In tool results, each citable unit carries its key: a [n] label before the text, or a "cite": "[n]" field on a JSON item. Cite that key.';

    private const TOLD_BEFORE = 'Your earlier answers in this conversation carry citation keys too. When you repeat or build on something from them, cite the same key.';

    private Own $own;

    /** @var array<int,array> what each number stands for */
    private array $units = [];

    /** @var array<int,string> the whole text behind a number, which is not kept */
    private array $texts = [];

    /** @var array<string,array<string,int>> of each earlier run, which number its marks have now */
    private array $before = [];

    /** @var array<int,true> the numbers that came from earlier answers */
    private array $carried = [];

    /** @param ?\Closure(array):void $tell takes an event for each new number */
    public function __construct(private Project $project, private ?\Closure $tell = null)
    {
        $this->own = new Own($project);
    }

    public function none(): bool
    {
        return $this->units === [];
    }

    public function told(): string
    {
        return self::TOLD.($this->carried === [] ? '' : "\n".self::TOLD_BEFORE);
    }

    public function add(array $unit, string $text = ''): int
    {
        $key = count($this->units) + 1;
        $this->units[$key] = ['key' => (string) $key] + $unit + ['kind' => 'kb_chunk', 'tool_name' => null, 'call_id' => null, 'title' => null, 'url' => null, 'item_id' => null, 'source_id' => null, 'source_name' => '', 'knowledge_base_id' => null, 'text_excerpt' => mb_substr($text, 0, self::EXCERPT), 'meta' => []];
        $this->texts[$key] = $text;
        $this->tell !== null && ($this->tell)(['type' => 'citation_registered', 'key' => $key] + array_intersect_key($this->units[$key], ['kind' => 1, 'tool_name' => 1, 'title' => 1, 'url' => 1]));

        return $key;
    }

    /** @param list<array> $items what a search found, or what an app handed along @return list<int> */
    public function found(array $items, ?string $tool = null, ?string $call = null): array
    {
        return array_map(function ($item) use ($tool, $call) {
            $name = (string) ($item['source_name'] ?? $item['meta']['source_name'] ?? '');

            return $this->add(['tool_name' => $tool, 'call_id' => $call, 'title' => $name === '' ? null : $name, 'item_id' => $item['id'] ?? null, 'source_id' => $item['source_id'] ?? null, 'source_name' => $name, 'knowledge_base_id' => $item['knowledge_base_id'] ?? null, 'meta' => (array) ($item['meta'] ?? [])], (string) ($item['text'] ?? ''));
        }, array_values($items));
    }

    // ------------------------------------------------------------------ what earlier answers cited

    /** An answer often builds on a document that an earlier one found. It can go on citing it. */
    public function carry(string $session): void
    {
        $runs = $this->project->db->column($this->project->sql("select r.id from {ai.agent_runs} r where r.session_id = ? and r.status = 'completed' and exists (select 1 from {ai.message_citations} c where c.run_id = r.id and c.cited) order by r.created_at desc, r.id limit ".self::RUNS), [$session]);
        $all = self::of($this->project, $runs);
        $this->take(array_filter(array_map(fn ($run) => $all[$run] ?? [], array_combine($runs, $runs))));
    }

    /** @param array<string,list<array>> $all what runs cited, the newest run first */
    public function take(array $all): void
    {
        $known = [];
        foreach ($all as $run => $units) {
            foreach ($units as $unit) {
                $same = $unit['item_id'] ?? json_encode([$unit['kind'], $unit['tool_name'], $unit['call_id'], $unit['url'], $unit['title'], $unit['text_excerpt']]);
                if (! isset($known[$same])) {
                    if (count($known) >= self::UNITS) {
                        continue;
                    }
                    $meta = (array) $unit['meta'];
                    unset($meta['citation_pages']);
                    $known[$same] = $this->add(['meta' => $meta] + array_diff_key($unit, ['key' => 1, 'cited' => 1, 'page' => 1, 'pages' => 1, 'page_exact' => 1, 'page_mentions' => 1, 'page_excerpts' => 1]));
                    $this->carried[$known[$same]] = true;
                }
                $this->before[$run][$unit['key']] = $known[$same];
            }
        }
    }

    /** An earlier answer with the numbers of this run. A mark that points at nothing any more goes. */
    public function again(string $run, string $content): string
    {
        return trim((string) preg_replace_callback(self::MARK, fn ($m) => isset($this->before[$run][$m[1]]) ? "[{$this->before[$run][$m[1]]}]" : '', $content));
    }

    /** @param list<string> $runs @return array<string,list<array>> what they cited, by run */
    public static function of(Project $project, array $runs, bool $all = false): array
    {
        if ($runs === []) {
            return [];
        }
        $found = [];
        $marks = implode(', ', array_fill(0, count($runs), '?'));
        foreach ($project->db->all($project->sql("select c.*, s.name as source_name from {ai.message_citations} c left join {ai.sources} s on s.id = c.source_id where c.run_id in ({$marks})".($all ? '' : ' and c.cited').' order by c.run_id, c.citation_key'), $runs) as $row) {
            $meta = json_decode($row['meta'] ?: '{}', true) ?: [];
            $pages = is_array($meta['citation_pages'] ?? null) ? $meta['citation_pages'] : [];
            isset($pages['page_excerpts']) && $pages['page_excerpts'] = (object) $pages['page_excerpts'];
            $found[$row['run_id']][] = ['key' => (string) $row['citation_key'], 'item_id' => $row['item_id'], 'source_id' => $row['source_id'], 'text_excerpt' => $row['text_excerpt'], 'meta' => $meta === [] ? new \stdClass : $meta, 'source_name' => $row['source_name'] ?? '', 'kind' => $row['kind'], 'tool_name' => $row['tool_name'], 'call_id' => $row['call_id'], 'title' => $row['title'], 'url' => $row['url'], 'knowledge_base_id' => $row['knowledge_base_id'], 'cited' => (bool) $row['cited']] + $pages;
        }

        return $found;
    }

    /** Without marks, for an answer whose numbers would mean something else now */
    public static function bare(string $content): string
    {
        return (string) preg_replace(self::MARK, '', $content);
    }

    // ------------------------------------------------------------------ the answer

    /** @return array{0:string,1:list<array>} the answer without marks that point at nothing, and what it cites */
    public function finish(string $content): array
    {
        $cited = [];
        $content = (string) preg_replace_callback(self::MARK, function ($m) use (&$cited) {
            $key = (int) $m[1];
            if (! isset($this->units[$key]) || (string) $key !== $m[1]) {
                return '';
            }
            $cited[$key] = $this->units[$key];

            return $m[0];
        }, $content);
        ksort($cited);
        try {
            $cited = (new Knowledge\Pages($this->project))->of($content, $cited, $this->texts);
        } catch (\Throwable $error) {
            // An answer without its page numbers is better than none
            $this->project->host?->log('ai', 'warning', "The pages of citations could not be worked out: {$error->getMessage()}");
        }

        return [$content, array_values(array_map(fn ($unit) => ['meta' => (object) $unit['meta']] + $unit + ['cited' => true], $cited))];
    }

    /** @return list<array> everything that could have been cited */
    public function all(): array
    {
        return array_values(array_map(fn ($unit) => ['meta' => (object) $unit['meta']] + $unit, $this->units));
    }

    /** @param list<array> $cited as finish() gave them */
    public function keep(string $run, array $cited): void
    {
        $cited = array_column($cited, null, 'key');
        $sources = array_values(array_unique(array_filter(array_map(fn ($unit) => Uuid::normal($unit['source_id'] ?? null), $this->units))));
        $there = $sources === [] ? [] : array_flip(array_column($this->own->all('ai.sources', ['id' => $sources]), 'id'));
        $rows = [];
        foreach ($this->units as $key => $unit) {
            $unit = $cited[$key] ?? $unit + ['cited' => false];
            if (! $unit['cited'] && isset($this->carried[$key])) {
                continue;
            }
            $source = Uuid::normal($unit['source_id'] ?? null);
            $rows[] = [
                'id' => Uuid::v4(), 'run_id' => $run, 'citation_key' => $key, 'kind' => $unit['kind'], 'tool_name' => self::cut($unit['tool_name'], 255), 'call_id' => self::cut($unit['call_id'], 255), 'title' => self::cut($unit['title'], 2000), 'url' => self::cut($unit['url'], 4000),
                'item_id' => Uuid::normal($unit['item_id'] ?? null), 'source_id' => $source !== null && isset($there[$source]) ? $source : null, 'knowledge_base_id' => Uuid::normal($unit['knowledge_base_id'] ?? null),
                'text_excerpt' => self::cut($unit['text_excerpt'], 4000), 'meta' => str_replace('\u0000', '', Sessions::json((object) $unit['meta'])), 'cited' => $this->project->db->mysql ? (int) $unit['cited'] : ($unit['cited'] ? 'true' : 'false'), 'created_at' => \Socket\Core\Support\Time::now(),
            ];
        }
        foreach ($rows as $row) {
            $this->own->insert('ai.message_citations', $row);
        }
    }

    private static function cut(?string $text, int $most): ?string
    {
        return $text === null ? null : str_replace("\0", '', mb_substr($text, 0, $most));
    }

    // ------------------------------------------------------------------ results of MCP servers

    /**
     * What a tool of an MCP server said, with numbers to cite
     *
     * @param  ?array  $rule  where the things to cite are in it: items, a path like $.results[*] or none, and the fields title and url
     */
    public function result(string $said, string $tool, array $arguments, ?array $rule, ?string $call = null): string
    {
        if (($rule['items'] ?? null) === 'none') {
            return $said;
        }
        if ($rule !== null && ($whole = json_decode($said)) !== null) {
            $matches = self::matches($whole, self::path((string) $rule['items']) ?? []);
            foreach ($matches as $one) {
                $key = $this->add(['kind' => 'tool_item', 'tool_name' => $tool, 'call_id' => $call, 'title' => self::field($one, $rule['title'] ?? null), 'url' => self::field($one, $rule['url'] ?? null), 'text_excerpt' => mb_substr(Sessions::json($one), 0, self::EXCERPT), 'meta' => json_decode(Sessions::json($one), true)]);
                $one->cite = "[{$key}]";
            }
            if ($matches !== []) {
                return Sessions::json($whole);
            }
        }
        $about = Sessions::json((object) $arguments);
        $key = $this->add(['kind' => 'tool_call', 'tool_name' => $tool, 'call_id' => $call, 'title' => $tool.' '.(mb_strlen($about) > 80 ? mb_substr($about, 0, 79).'…' : $about), 'meta' => ['raw' => mb_substr($said, 0, self::RAW), 'arguments' => (object) $arguments] + (mb_strlen($said) > self::RAW ? ['raw_truncated' => true] : [])], $said);

        return "[{$key}] {$said}";
    }

    /** @return ?string what is wrong with the rules for the tools of an MCP server */
    public static function wrong(mixed $rules): ?string
    {
        if ($rules === null) {
            return null;
        }
        if (! is_array($rules) || ($rules !== [] && array_is_list($rules))) {
            return 'citation_mapping must be an object or null';
        }
        foreach ($rules as $tool => $rule) {
            $where = "citation_mapping['".mb_substr((string) $tool, 0, 100)."']";
            if ($tool === '') {
                return 'citation_mapping keys must be non-empty tool names';
            }
            if (! is_array($rule) || ($rule !== [] && array_is_list($rule))) {
                return "{$where} must be an object";
            }
            if (($more = array_diff(array_keys($rule), ['items', 'title', 'url'])) !== []) {
                return "{$where} has unknown key(s) ".implode(', ', $more).'; allowed: items, title, url';
            }
            if (! is_string($rule['items'] ?? null)) {
                return "{$where}.items is required: a JSONPath or \"none\"";
            }
            if ($rule['items'] !== 'none' && self::path($rule['items']) === null) {
                return "{$where}.items: unsupported JSONPath. It begins with $, and may have .name, ['name'], [n], [*] and .*";
            }
            foreach (['title', 'url'] as $name) {
                if (array_key_exists($name, $rule) && (! is_string($rule[$name]) || ! preg_match('/^[^.]+(\.[^.]+)*$/D', $rule[$name]))) {
                    return "{$where}.{$name} must be a dotted field name like \"meta.title\"";
                }
            }
        }

        return null;
    }

    /** @return ?list<string|int|null> the steps of a path, null for "all of them", or null when it is no such path */
    private static function path(string $path): ?array
    {
        if (strlen($path) > 1000 || ! preg_match('/^\$(?:\.\*|\[\*\]|\.[A-Za-z_][\w-]*|\[-?\d{1,9}\]|\[\'[^\']+\'\])*$/D', $path)) {
            return null;
        }
        preg_match_all('/(\.\*|\[\*\])|\.([A-Za-z_][\w-]*)|\[(-?\d+)\]|\[\'([^\']+)\'\]/', $path, $all, PREG_SET_ORDER | PREG_UNMATCHED_AS_NULL);

        return array_map(fn ($m) => $m[1] !== null ? null : ($m[2] ?? $m[4] ?? (int) $m[3]), $all);
    }

    /** @return list<\stdClass> */
    private static function matches(mixed $whole, array $path): array
    {
        $nodes = [$whole];
        foreach ($path as $wanted) {
            $next = [];
            foreach ($nodes as $node) {
                $step = $wanted;
                if ($step === null) {
                    array_push($next, ...array_values(is_object($node) ? get_object_vars($node) : (is_array($node) ? $node : [])));
                } elseif (is_int($step)) {
                    $step < 0 && is_array($node) && $step += count($node);
                    is_array($node) && isset($node[$step]) && $next[] = $node[$step];
                } elseif (is_object($node) && isset($node->{$step})) {
                    $next[] = $node->{$step};
                }
            }
            $nodes = $next;
        }

        return array_slice(array_values(array_filter($nodes, fn ($node) => $node instanceof \stdClass)), 0, 1000);
    }

    private static function field(\stdClass $one, ?string $name): ?string
    {
        $value = $one;
        foreach ($name === null ? [] : explode('.', $name) as $part) {
            $value = $value instanceof \stdClass ? $value->{$part} ?? null : null;
        }

        return is_string($value) && $value !== '' ? $value : null;
    }
}
