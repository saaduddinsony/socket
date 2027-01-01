<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Files;
use Socket\Core\Ai\Keys;
use Socket\Core\Ai\Llm;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Settings;
use Socket\Core\Ai\Stopped;
use Socket\Core\Data\Own;
use Socket\Core\Db\Db;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Net;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * Reads the documents that wait, and puts them into the knowledge bases that want them.
 *
 * It works in turns: a host may end a program at any moment, so whatever is done is written down, and the next turn goes on
 * from there. Only one turn runs at a time. A document that stopped a turn three times without getting further has failed.
 */
final class Work
{
    private const TRIES = 3;

    private const SUMMARY = 'You are a document summarizer. Produce a comprehensive summary of the following document. The summary should capture all key topics, entities, facts, and relationships so that it can be used for semantic search. Be thorough but concise.';

    private Own $own;

    private Settings $settings;

    private Keys $keys;

    private Shelf $shelf;

    private Details $details;

    private float $until = 0;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
        $this->settings = new Settings($project);
        $this->keys = new Keys($project);
        $this->shelf = new Shelf($project);
        $this->details = new Details($project, $this->settings, $this->keys);
    }

    /** @return ?array{0:string,1:array} the table and the row that comes next */
    private function next(): ?array
    {
        foreach (['ai.sources' => ['extraction_status', 'extracting'], 'ai.indexed_sources' => ['index_status', 'indexing'], 'ai.enrichment_configs' => ['status', 'enriching']] as $table => [$column, $busy]) {
            $row = $this->project->db->one($this->project->sql("select * from {{$table}} where {$column} in ('pending', '{$busy}') and (alive_at is null or alive_at <= ?) order by created_at, id limit 1"), [Time::now()]);
            if ($row !== null) {
                return [$table, $row];
            }
        }

        return null;
    }

    /** @param int $seconds begins nothing new after so many */
    public function tick(int $seconds): void
    {
        if ($this->next() === null) {
            return;
        }
        $lock = $this->project->config['prefix'].'knowledge';
        if (! $this->project->db->lock($lock)) {
            return;
        }
        $was = Net::$meanwhile;
        try {
            ignore_user_abort(true);
            function_exists('set_time_limit') && @set_time_limit(0);
            $this->until = microtime(true) + $seconds;
            while (microtime(true) < $this->until && ($next = $this->next()) !== null) {
                $this->one(...$next);
            }
        } finally {
            Net::$meanwhile = $was;
            $this->project->db->unlock($lock);
        }
    }

    private function one(string $table, array $row): void
    {
        $source = $table === 'ai.sources';
        [$column, $busy] = $source ? ['extraction_status', 'extracting'] : ($table === 'ai.enrichment_configs' ? ['status', 'enriching'] : ['index_status', 'indexing']);
        $mine = ['id' => $row['id'], 'task_id' => $row['task_id']];
        $save = fn (array $set) => $this->own->update($table, $mine + [$column => $busy], $set);
        if ((int) $row['attempts'] >= self::TRIES) {
            $this->own->update($table, $mine, [$column => 'failed', 'error_message' => $row['error_message'] ?? 'The server stopped this three times in the middle. The file may be too large for it.'] + ($source ? ['error_code' => 'timeout', 'updated_at' => Time::now()] : []));

            return;
        }
        if ($this->own->update($table, $mine + [$column => $row[$column]], [$column => $busy, 'attempts' => (int) $row['attempts'] + 1, 'alive_at' => null]) === 0) {
            return;
        }
        // Asked for about once a second while a model works, which also keeps the connection to the database open
        $asked = 0.0;
        $still = true;
        $goOn = function () use ($table, $mine, $column, $busy, &$asked, &$still): bool {
            if ($still && microtime(true) - $asked > 1.5) {
                $still = $this->project->db->value($this->project->sql("select {$column} from {{$table}} where id = ? and task_id = ?"), array_values($mine)) === $busy;
                $asked = microtime(true);
            }

            return $still;
        };
        Net::$meanwhile = fn () => $goOn();
        // Further than before, so whatever stops it next is a first time again. False when this turn is over.
        $further = function (array $set = []) use ($save): bool {
            $save($set + ['attempts' => 0]);

            return microtime(true) < $this->until;
        };
        $failed = null;
        try {
            $done = match ($table) {
                'ai.sources' => $this->extract($row, $goOn, $further),
                'ai.indexed_sources' => $this->index($row, $goOn, $further),
                default => $this->details->read($row, $goOn, $further),
            };
            if ($done !== null) {
                $kept = $save($done + ['error_message' => null, 'attempts' => 0, 'alive_at' => null] + ($source ? ['error_code' => null, 'updated_at' => Time::now()] : []));
                if ($kept === 0 && $source && $this->own->one($table, ['id' => $row['id']]) === null) {
                    // Deleted in the last moment. What was written meanwhile belongs to nobody.
                    $this->shelf->clear($row['id']);
                }
                $kept > 0 && $table === 'ai.indexed_sources' && $this->details->wake($row['knowledge_base_id']);
            } else {
                // The next turn goes on, and does not count this one
                $save(['attempts' => 0]);
            }
        } catch (Stopped) {
            // Cancelled, removed, or begun again meanwhile. Whoever did that wrote it down.
        } catch (Later $later) {
            $failed = [$later->getMessage(), 'transient', true];
        } catch (LlmError $error) {
            $failed = [$error->getMessage(), $error->status === 429 ? 'rate_limited' : ($error->again ? 'transient' : 'permanent'), $error->again];
        } catch (Unreadable|Fail $error) {
            $failed = [$error->getMessage(), 'permanent', false];
        } catch (\Throwable $error) {
            $this->project->host?->log('ai', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'source' => $row['source_id'] ?? $row['id']]);
            $failed = ['Something went wrong inside Socket. The project\'s logs say what.', 'internal', false];
        }
        if ($failed !== null) {
            [$why, $code, $again] = $failed;
            $again = $again && (int) $row['attempts'] + 1 < self::TRIES;
            $save([$column => $again ? 'pending' : 'failed', 'error_message' => mb_strcut($why, 0, 2000), 'alive_at' => $again ? Time::in(20 * 3 ** (int) $row['attempts']) : null] + ($source ? ['error_code' => $code, 'updated_at' => Time::now()] : []));
        }
    }

    // ------------------------------------------------------------------ from a file to text

    private function extract(array $row, \Closure $goOn, \Closure $further): ?array
    {
        $id = $row['id'];
        $auto = json_decode($row['auto_metadata'] ?: '{}', true) ?: [];
        $way = Reader::way($auto['extraction_model'] ?? null) ?? Reader::way($this->settings->get('EXTRACTION_DEFAULT_METHOD')) ?? 'auto';
        $change = [];
        $notes = "{$id}/derivatives/reading/sofar.json";
        $reader = new Reader($this->settings, $this->keys);
        $web = ($auto['source_type'] ?? '') === 'url';
        $sofar = json_decode($this->shelf->read(Files::SOURCES."/{$notes}") ?? '[]', true) ?: [];
        if (($sofar['task'] ?? null) !== $row['task_id']) {
            $sofar = [];
        }
        $page = null;
        if ($web && $sofar === []) {
            $page = (new Sites($this->settings, $this->project->url()))->page((string) $auto['origin_url']);
            if (! $goOn()) {
                throw new Stopped;
            }
            if (mb_strlen($page['title']) > 0) {
                $row['name'] === $auto['origin_url'] && $change['name'] = mb_substr($page['title'], 0, 255);
                $auto['page_title'] = mb_substr($page['title'], 0, 500);
            }
            [$end, $data] = $page['file'] ?? ['html', $page['html'] !== '' ? $page['html'] : $page['markdown']];
            $change['storage_path'] = $this->shelf->put("{$id}/original/page.{$end}", $data, $end === 'html' ? 'text/html; charset=utf-8' : Reader::TYPES[".{$end}"]);
            $change['file_type'] = $end === 'html' ? 'text/html' : Reader::TYPES[".{$end}"];
            $further($change);
            $row = $change + $row;
        }
        if ($page !== null && $page['file'] === null) {
            $read = ['pages' => [Plain::clean($page['markdown'])], 'by' => 'url', 'seen' => 0];
        } else {
            $data ??= $this->shelf->read($row['storage_path']) ?? throw new Unreadable('The file is no longer in Storage');
            $read = $reader->read($data, (string) strrchr($row['storage_path'], '.'), $way, $sofar, $goOn, function (array $sofar) use ($notes, $row, $further) {
                $this->shelf->put($notes, (string) json_encode($sofar + ['task' => $row['task_id']], JSON_UNESCAPED_UNICODE), 'application/json');

                return $further();
            });
            unset($data);
        }
        if ($read === null) {
            return null;
        }
        if (! $goOn()) {
            throw new Stopped;
        }
        $pages = array_map(trim(...), $read['pages']);
        $text = implode("\n\n", $pages);
        if (trim($text) === '') {
            throw new Unreadable('There is no text in this file');
        }
        $this->shelf->clear($id, 'derivatives/');
        $made = ['markdown' => [['storage_path' => $this->shelf->put("{$id}/derivatives/markdown/content.md", $text, 'text/markdown; charset=utf-8'), 'format' => null]]];
        if (count($pages) > 1 || str_ends_with(strtolower($row['storage_path']), '.pdf')) {
            $made['page_text'] = array_map(fn ($place, $at) => ['page' => $at + 1, 'start' => $place[0], 'end' => $place[1]], Chunks::pages($pages, 2), array_keys($pages));
        }

        $about = ['extraction_method' => $read['by'], 'extracted_at' => Time::json(Time::now()), 'stats' => ['page_count' => count($pages), 'total_chars' => mb_strlen($text), 'pages_read_by_model' => $read['seen']]]
            + ($read['seen'] > 0 ? ['vision_model' => $this->settings->get('VISION_MODEL')] : []) + array_diff_key($auto, ['vision_model' => 1]);

        return $change + ['extraction_status' => 'extracted', 'derivatives' => self::json($made), 'auto_metadata' => self::json($about)];
    }

    // ------------------------------------------------------------------ from text into a knowledge base

    private function index(array $row, \Closure $goOn, \Closure $further): ?array
    {
        $base = $this->own->one('ai.knowledge_bases', ['id' => $row['knowledge_base_id']]) ?? throw new Stopped;
        $source = $this->own->one('ai.sources', ['id' => $row['source_id']]) ?? throw new Stopped;
        if ($source['extraction_status'] !== 'extracted') {
            throw new Unreadable("Source must be extracted first (status: {$source['extraction_status']})");
        }
        $config = json_decode($base['indexing_config'] ?: '{}', true) ?: [];
        $state = json_decode($row['stats'] ?: '{}', true) ?: [];
        $made = json_decode($source['derivatives'] ?: '{}', true) ?: [];
        $place = $made['markdown'][0]['storage_path'] ?? '';
        $kind = Kinds::of($config);
        $strategy = Kinds::name($config);
        $model = $kind['embedding'] === null ? null : (string) ($config['embedding_model'] ?? $this->settings->get($kind['embedding']));
        $key = $model === null ? '' : $this->keys->for($model);
        $table = $kind['table'];
        $trees = new Trees($this->project, $this->settings, $this->keys);
        if (($state['task'] ?? null) !== $row['task_id']) {
            $text = $this->shelf->read($place) ?? throw new Unreadable('The text of this source is no longer in Storage. Extract it again.');
            // A long document may take a model several turns. What it found so far stands in the stats meanwhile.
            $sofar = ($state['making']['task'] ?? null) === $row['task_id'] ? $state['making'] : [];
            $keep = fn (array $sofar): bool => $goOn() ? $further(['stats' => self::json(['making' => ['task' => $row['task_id']] + $sofar])]) : throw new Stopped;
            $rows = match ($strategy) {
                'full_document' => [$this->summary($config, $text, $place, $goOn, $made)],
                'page_index', 'graph_index' => $trees->build($strategy, $config, $text, array_map(fn ($page) => [$page['start'], $page['end']], $made['page_text'] ?? []), $sofar, $goOn, $keep),
                'doc2json' => ($one = (new Extraction($this->settings, $this->keys))->read($config, $text, $sofar, $goOn, $keep)) === null ? null : [$one],
                default => $this->chunks($config, $text, $made),
            };
            if ($rows === null) {
                return null;
            }
            $toc = $kind['toc'] === null ? null : ['id' => Uuid::v4(), 'doc_name' => $source['name'], 'structure' => self::json(Tree::structure($rows))];
            $state = ['task' => $row['task_id'], 'artifact_count' => count($rows), 'total_chars' => mb_strlen($text), 'cost' => 0] + match ($strategy) {
                'full_document' => ['summary_chars' => mb_strlen($rows[0]['summary']), 'summary_tokens' => $rows[0]['summary_tokens'], 'full_text_tokens' => $rows[0]['full_text_tokens'], 'summary_model' => $rows[0]['summary_model'], 'strategy' => $strategy],
                'doc2json' => ['summary_chars' => mb_strlen($rows[0]['summary']), 'summary_tokens' => $rows[0]['summary_tokens'], 'input_tokens' => $rows[0]['input_tokens'], 'window_count' => $rows[0]['window_count'], 'extraction_model' => $rows[0]['extraction_model'], 'strategy' => $strategy],
                'page_index', 'graph_index' => ['total_tokens' => array_sum(array_column($rows, 'tokens')), 'node_count' => count($rows), 'strategy' => $strategy],
                default => ['total_tokens' => array_sum(array_column($rows, 'tokens'))],
            } + ($model === null ? [] : ['embedding_model' => $model]);
            unset($text);
            if (! $goOn()) {
                throw new Stopped;
            }
            // What was there goes when the new is ready to take its place, and not before
            $this->project->db->transaction(function () use ($row, $kind, $toc, $rows, $further, $state) {
                foreach (Kinds::TABLES as $old) {
                    $this->project->db->run($this->project->sql("delete from {ai.{$old}} where indexed_source_id = ?"), [$row['id']]);
                }
                $belongs = ['indexed_source_id' => $row['id'], 'knowledge_base_id' => $row['knowledge_base_id'], 'source_id' => $row['source_id']];
                if ($toc !== null) {
                    $this->fill("ai.{$kind['toc']}", [$toc + $belongs + ['created_at' => Time::now()]]);
                    $belongs['toc_id'] = $toc['id'];
                    $rows = array_map(fn ($one) => ['meta' => self::json($one['meta'])] + $one, $rows);
                }
                $this->fill("ai.{$kind['table']}", array_map(fn ($one) => ['id' => Uuid::v4()] + $belongs + $one + ['created_at' => Time::now()], $rows));
                $further(['stats' => self::json($state)]);
            });
            unset($rows);
        }
        if ($kind['toc'] !== null && ! $trees->study($strategy, $config, $row, $goOn, $further)) {
            return null;
        }
        $db = $this->project->db;
        $column = $strategy === 'graph_index' ? 'coalesce(c.summary, c.text)' : 'c.'.Db::quote($kind['words']);
        $most = max(10_000, (int) $this->settings->get('EMBEDDING_MAX_TOKENS_PER_BATCH'));
        while ($model !== null) {
            $wait = $db->all($this->project->sql("select c.id, {$column} as words, c.meta from {ai.{$table}} c left join {ai.embeddings} e on e.item_id = c.id and e.embedding_model = ? where c.indexed_source_id = ? and e.item_id is null order by c.id limit ".Vectors::TOGETHER), [$model, $row['id']]);
            if ($wait === []) {
                break;
            }
            $texts = [];
            $tokens = 0;
            foreach ($wait as $one) {
                $headers = json_decode($one['meta'] ?: '{}', true)['headers'] ?? [];
                $text = self::short(($headers === [] ? '' : implode(' > ', $headers)."\n\n").$one['words']);
                $tokens += Chunks::tokens($text);
                if ($texts !== [] && $tokens > $most) {
                    break;
                }
                $texts[$one['id']] = $text;
            }
            [$vectors, $cost] = Vectors::of($model, $key, array_values($texts), microtime(true) + 120);
            if (! $goOn()) {
                throw new Stopped;
            }
            $this->fill('ai.embeddings', array_map(function ($id, $vector) use ($row, $model, $table) {
                return ['item_id' => $id, 'embedding_model' => $model, 'item_table' => $table, 'indexed_source_id' => $row['id'], 'knowledge_base_id' => $row['knowledge_base_id'], 'source_id' => $row['source_id'], 'dims' => count($vector), 'embedding' => Vectors::pack($vector)]
                    + array_combine(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'], Vectors::signs($vector));
            }, array_keys($texts), $vectors));
            $state['embedding_dim'] = count($vectors[0]);
            $state['cost'] += $cost;
            if (! $further(['stats' => self::json($state)])) {
                return null;
            }
        }
        $cost = $state['cost'];
        unset($state['task'], $state['cost']);

        return ['index_status' => 'indexed', 'indexed_at' => Time::now(), 'stats' => self::json($state + ($model === null ? [] : ['embedding_tokens' => $cost])), 'indexing_config_snapshot' => self::json($config)];
    }

    /** @return list<array> */
    private function chunks(array $config, string $text, array $made): array
    {
        $size = (int) ($config['chunk_size'] ?? $this->settings->get('CHUNK_EMBED_DEFAULT_CHUNK_SIZE'));
        $overlap = (int) ($config['overlap'] ?? $this->settings->get('CHUNK_EMBED_DEFAULT_OVERLAP'));
        $places = array_map(fn ($page) => [$page['start'], $page['end']], $made['page_text'] ?? []);
        $rows = [];
        foreach (Chunks::cut($text, $size, $overlap) as $at => $chunk) {
            $meta = ($places === [] ? [] : ['pages' => Chunks::on($places, $chunk['start'], $chunk['end'])]) + ($chunk['headers'] === [] ? [] : ['headers' => $chunk['headers']]);
            $rows[] = ['text' => $chunk['text'], 'chunk_index' => $at, 'start_char' => $chunk['start'], 'end_char' => $chunk['end'], 'tokens' => $chunk['tokens'], 'meta' => self::json($meta === [] ? new \stdClass : $meta)];
        }

        return $rows !== [] ? $rows : throw new Unreadable('There is no text in this source');
    }

    private function summary(array $config, string $text, string $place, \Closure $goOn, array $made): array
    {
        $model = (string) ($config['summary_model'] ?? $this->settings->get('FULLDOC_SUMMARY_MODEL'));
        $answer = (new Llm(fn () => null, $goOn))->ask($model, $this->keys->for($model), self::SUMMARY, [['role' => 'user', 'content' => mb_substr($text, 0, (int) $this->settings->get('FULLDOC_SUMMARY_INPUT_CHARS'))]], [], ['max_tokens' => (int) $this->settings->get('FULLDOC_SUMMARY_MAX_TOKENS')], microtime(true) + 170);
        $summary = trim(Plain::clean($answer['content']));
        if ($summary === '') {
            throw new LlmError($answer['cut'] ? 'The model used all its tokens before it wrote a summary. Raise Full Doc Summary Max Tokens in Settings.' : 'The model wrote no summary');
        }

        return ['summary' => $summary, 'full_text_path' => $place, 'summary_model' => $model, 'summary_tokens' => Chunks::tokens($summary), 'full_text_tokens' => Chunks::tokens($text), 'meta' => self::json(isset($made['page_text']) ? ['page_count' => count($made['page_text'])] : new \stdClass)];
    }

    /** No model takes more than about 8000 tokens to make one embedding of */
    private static function short(string $text): string
    {
        while (($tokens = Chunks::tokens($text)) > 7500) {
            $text = mb_substr($text, 0, (int) (mb_strlen($text) * 7400 / $tokens));
        }

        return $text;
    }

    /** Many rows in few requests to the database */
    private function fill(string $table, array $rows): void
    {
        $db = $this->project->db;
        foreach (array_chunk($rows, 32) as $some) {
            $columns = implode(', ', array_map(fn ($column) => Db::quote($column), array_keys($some[0])));
            $marks = implode(', ', array_fill(0, count($some), '('.implode(', ', array_fill(0, count($some[0]), '?')).')'));
            $db->run($this->project->sql("insert into {{$table}} ({$columns}) values {$marks}"), array_merge(...array_map(array_values(...), $some)));
        }
    }

    private static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PRESERVE_ZERO_FRACTION);
    }
}
