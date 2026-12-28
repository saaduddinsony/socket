<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Files;
use Socket\Core\Ai\Refused;
use Socket\Core\Ai\Settings;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Multipart;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Storage\Disk;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** The documents of a project, at /api/sources */
final class Sources
{
    /** The largest document, in bytes. Larger ones could not be read with the memory that hosts allow. */
    private const MOST = 50_000_000;

    private Own $own;

    private Shelf $shelf;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
        $this->shelf = new Shelf($project);
    }

    private static function bad(string $message, int $status = 400): never
    {
        throw new Fail($status, $status === 404 ? 'not_found' : 'bad_request', $message);
    }

    /** @param array<string,mixed> $raw with objects as objects */
    public function answer(string $method, string $path, array $body, array $raw, Request $request): ?Reply
    {
        if ($path === '') {
            return $method === 'GET' ? $this->list($request) : null;
        }
        if ($method === 'POST' && in_array($path, ['/upload', '/import-url', '/import-from-storage'], true)) {
            $this->project->studying = true;

            return match ($path) {
                '/upload' => $this->upload($request),
                '/import-url' => $this->pages($body),
                default => $this->taken($body),
            };
        }
        if (! preg_match('#^/([^/]+)(?:/(download|page-texts|cancel|reextract|derivatives/([^/]+)/download))?$#D', $path, $m)) {
            return null;
        }
        $id = Uuid::normal($m[1]);
        $row = ($id === null ? null : $this->own->one('ai.sources', ['id' => $id])) ?? self::bad('Source not found', 404);
        $what = isset($m[3]) ? 'derivative' : ($m[2] ?? '');

        return match ("{$method} {$what}") {
            'GET ' => Reply::json(self::shown($row, true)),
            'PATCH ' => $this->change($row, $body, $raw),
            'DELETE ' => $this->remove($row),
            'GET download' => $this->file($row['storage_path'], $row['file_type'], (string) $row['name'], (string) strrchr($row['storage_path'], '.')),
            'GET page-texts' => $this->pageTexts($row, $request),
            'GET derivative' => $this->derivative($row, rawurldecode($m[3]), $request),
            'POST cancel' => $this->cancel($row),
            'POST reextract' => $this->again($row, $body),
            default => null,
        };
    }

    public static function shown(array $row, bool $all = false): array
    {
        return ['id' => $row['id'], 'name' => $row['name'], 'file_type' => $row['file_type'], 'storage_path' => $row['storage_path'], 'extraction_status' => $row['extraction_status'], 'derivatives' => json_decode($row['derivatives'] ?: '{}'),
            'metadata' => json_decode($row['metadata'] ?: '{}'), 'auto_metadata' => json_decode($row['auto_metadata'] ?: '{}'), 'error_message' => $row['error_message'], 'error_code' => $row['error_code'], 'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at'])]
            + ($all ? ['task_id' => $row['task_id']] : []);
    }

    private function list(Request $request): Reply
    {
        $asked = Lists::asked($request, ['created_at', 'name']);
        $where = $values = [];
        if (($status = $request->param('status') ?? '') !== '') {
            $where[] = 'extraction_status = ?';
            $values[] = $status;
        }
        if ($asked['like'] !== null) {
            $where[] = "lower(name) like ? escape '!'";
            $values[] = $asked['like'];
        }
        $where = $where === [] ? '' : ' where '.implode(' and ', $where);
        $db = $this->project->db;
        $rows = $db->all($this->project->sql("select * from {ai.sources}{$where} order by {$asked['order']}, id limit {$asked['limit']} offset {$asked['offset']}"), $values);
        $this->project->studying = array_filter($rows, fn ($row) => in_array($row['extraction_status'], ['pending', 'extracting'], true)) !== [];

        return Reply::json(['sources' => array_map(fn ($row) => self::shown($row), $rows), 'total' => (int) $db->value($this->project->sql("select count(*) from {ai.sources}{$where}"), $values), 'limit' => $asked['limit'], 'offset' => $asked['offset']]);
    }

    // ------------------------------------------------------------------ new ones

    private function upload(Request $request): Reply
    {
        [$kind, $options] = $request->contentType();
        $kind === 'multipart/form-data' || self::bad('Send the file as a form, in the field "file"');
        $form = $request->form ?? Multipart::read($request->stream(), $options['boundary'] ?? '', (new Disk($this->project))->folder('tmp'), self::MOST);
        try {
            $file = $form['files'][0] ?? self::bad('No file provided');
            if (in_array($file['error'], [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true) || $file['size'] > self::MOST) {
                self::bad('The file is larger than '.(self::MOST / 1_000_000).' MB. Divide it, or put it in Storage and make it smaller.', 413);
            }
            $file['error'] === 0 || self::bad('The upload did not arrive whole');
            $file['size'] > 0 || self::bad('The file is empty');
            $named = trim($file['name']) === '' ? self::bad('No filename') : $file['name'];
            ($wrong = Reader::wrong($named)) === null || self::bad($wrong);
            $metadata = ($form['fields']['metadata'] ?? '') === '' ? new \stdClass : json_decode($form['fields']['metadata']);
            $metadata instanceof \stdClass || self::bad('Invalid metadata JSON');
            $way = Reader::way($form['fields']['extraction_model'] ?? null);
            $name = Lists::text(($form['fields']['name'] ?? '') === '' ? mb_substr($named, 0, 255) : $form['fields']['name'], 'name', 255);
            $end = strtolower((string) strrchr($named, '.'));
            // The end of the name says how it is read, so it also says what it is
            $type = $file['type'] === '' || $file['type'] === 'application/octet-stream' ? Reader::TYPES[$end] : mb_substr($file['type'], 0, 255);

            return $this->keep($name, $named, $type, $metadata, ['origin_path' => $named] + ($way === null ? [] : ['extraction_model' => $way]), $file['path']);
        } finally {
            foreach ($form['files'] as $one) {
                is_file($one['path']) && @unlink($one['path']);
            }
        }
    }

    private function taken(array $body): Reply
    {
        $bucket = Lists::text($body['bucket'] ?? null, 'bucket', 100, false);
        $path = Lists::text($body['path'] ?? null, 'path', 1024, false);
        $bucket !== null && $path !== null || self::bad('bucket and path are required');
        ($wrong = Reader::wrong($path)) === null || self::bad($wrong);
        $way = Reader::way($body['extraction_model'] ?? null) ?? 'auto';
        $named = basename($path);
        $name = Lists::text($body['name'] ?? null, 'name', 255, false) ?? mb_substr(pathinfo($named, PATHINFO_FILENAME), 0, 255);
        $there = $this->shelf->open("{$bucket}/{$path}") ?? self::bad("File not found in storage: {$bucket}/{$path}", 404);
        (int) ($there->headers['content-length'] ?? 0) <= self::MOST || self::bad('The file is larger than '.(self::MOST / 1_000_000).' MB', 413);
        $copy = (new Disk($this->project))->temporary();
        try {
            file_put_contents($copy, $there->text(true));

            return $this->keep($name, $named, Reader::TYPES[strtolower((string) strrchr($named, '.'))], new \stdClass, ['origin_path' => $path, 'extraction_model' => $way, 'imported_from_storage' => true, 'origin_bucket' => $bucket], $copy);
        } finally {
            is_file($copy) && @unlink($copy);
        }
    }

    private function keep(string $name, string $named, string $type, \stdClass $metadata, array $auto, string $file): Reply
    {
        $hash = hash_file('sha256', $file);
        $this->known($hash);
        $id = Uuid::v4();
        $input = fopen($file, 'rb');
        try {
            $place = $this->shelf->put("{$id}/original/".Shelf::name($named), $input, $type);
        } finally {
            is_resource($input) && fclose($input);
        }
        $row = ['id' => $id, 'name' => $name, 'file_type' => $type, 'storage_path' => $place, 'extraction_status' => 'pending'];
        try {
            $this->own->insert('ai.sources', $row + ['metadata' => self::json($metadata), 'auto_metadata' => self::json($auto), 'content_hash' => $hash, 'task_id' => $task = Uuid::v4(), 'created_at' => Time::now(), 'updated_at' => Time::now()]);
        } catch (DbError $error) {
            $this->shelf->clear($id);
            // Somebody else brought the same document at the same moment
            $this->known($hash);
            throw $error;
        }

        return Reply::json($row + ['task_id' => $task], 201);
    }

    private function known(string $hash): void
    {
        $row = $this->own->one('ai.sources', ['content_hash' => $hash]);
        if ($row !== null) {
            throw new Refused(409, ['error' => 'duplicate_source', 'message' => 'A source with identical content already exists in this project.', 'duplicate' => ['id' => $row['id'], 'name' => $row['name'], 'file_type' => $row['file_type'], 'extraction_status' => $row['extraction_status'], 'created_at' => Time::json($row['created_at'])]]);
        }
    }

    private function pages(array $body): Reply
    {
        $mode = $body['mode'] ?? null;
        in_array($mode, ['urls', 'crawl', 'sitemap'], true) || self::bad('mode must be one of: urls, crawl, sitemap');
        $most = (int) $this->settings->get('URL_IMPORT_MAX_PAGES');
        $most = max(1, min(is_numeric($body['max_pages'] ?? null) ? (int) $body['max_pages'] ?: $most : $most, $most));
        $sites = new Sites($this->settings, $this->project->url());
        $why = null;
        $fine = function (array $urls) use ($sites, &$why, $most): array {
            $some = [];
            foreach ($urls as $url) {
                $wrong = $sites->wrong($url);
                $why ??= $wrong;
                $wrong === null && $some[strtolower(Sites::plain($url))] ??= trim($url);
                if (count($some) >= $most) {
                    break;
                }
            }

            return array_values($some);
        };
        try {
            if ($mode === 'urls') {
                is_array($body['urls'] ?? null) && $body['urls'] !== [] || self::bad('urls must be a non-empty list');
                $urls = $fine(array_slice(array_values($body['urls']), 0, 1000));
                $urls !== [] || self::bad('No valid URLs provided. '.$why);
            } else {
                $url = $fine([$body['url'] ?? null])[0] ?? self::bad(($mode === 'crawl' ? 'A valid url is required for crawl mode. ' : 'A valid sitemap url is required. ').$why);
                $urls = $fine($mode === 'crawl' ? $sites->linked($url, $most) : $sites->mapped($url, $most));
                $urls !== [] || self::bad($mode === 'crawl' ? 'No pages found there' : 'No URLs found in sitemap');
            }
        } catch (Unreadable|Later $error) {
            self::bad($error->getMessage());
        }
        $made = [];
        $this->project->db->transaction(function () use ($urls, &$made) {
            $made = [];
            foreach ($urls as $url) {
                $id = Uuid::v4();
                $this->own->insert('ai.sources', ['id' => $id, 'name' => mb_substr($url, 0, 255), 'file_type' => 'text/html', 'storage_path' => Files::SOURCES."/{$id}/original/page.html", 'extraction_status' => 'pending', 'metadata' => '{}', 'auto_metadata' => self::json(['origin_url' => $url, 'source_type' => 'url']), 'task_id' => Uuid::v4(), 'created_at' => Time::now(), 'updated_at' => Time::now()]);
                $made[] = ['id' => $id, 'name' => mb_substr($url, 0, 255), 'url' => $url];
            }
        });

        return Reply::json(['sources' => $made, 'count' => count($made)], 201);
    }

    // ------------------------------------------------------------------ one of them

    private function change(array $row, array $body, array $raw): Reply
    {
        $set = [];
        if (array_key_exists('name', $body)) {
            $set['name'] = Lists::text($body['name'], 'name', 255);
        }
        if (array_key_exists('metadata', $body)) {
            $given = $raw['metadata'] ?? new \stdClass;
            $given instanceof \stdClass || self::bad('metadata must be an object');
            foreach (['extraction_model', 'source_type', 'source_url'] as $ours) {
                unset($given->{$ours});
            }
            $set['metadata'] = self::json($given);
            strlen($set['metadata']) <= 200_000 || self::bad('metadata is too large');
        }
        $set !== [] || self::bad('No valid fields to update');
        $this->own->update('ai.sources', ['id' => $row['id']], $set + ['updated_at' => Time::now()]);

        return Reply::json(self::shown($this->own->one('ai.sources', ['id' => $row['id']]), true));
    }

    private function remove(array $row): Reply
    {
        $names = $this->project->db->column($this->project->sql('select k.name from {ai.indexed_sources} i join {ai.knowledge_bases} k on k.id = i.knowledge_base_id where i.source_id = ? order by k.name'), [$row['id']]);
        $this->own->delete('ai.sources', ['id' => $row['id']]);
        $this->shelf->clear($row['id']);

        return Reply::json(['message' => 'Source deleted'] + ($names === [] ? [] : ['warning' => 'This source was indexed in '.count($names).' knowledge base(s): '.implode(', ', $names).'. What they had of it is gone too.']));
    }

    private function cancel(array $row): Reply
    {
        $done = $this->own->update('ai.sources', ['id' => $row['id'], 'extraction_status' => ['pending', 'extracting']], ['extraction_status' => 'cancelled', 'error_message' => 'Cancelled by user', 'updated_at' => Time::now()]);
        $done > 0 || self::bad("Cannot cancel extraction with status '{$row['extraction_status']}'", 409);

        return Reply::json(['message' => 'Extraction cancelled']);
    }

    private function again(array $row, array $body): Reply
    {
        $auto = json_decode($row['auto_metadata'] ?: '{}', true) ?: [];
        $way = Reader::way($body['extraction_model'] ?? null);
        $way === null || $auto['extraction_model'] = $way;
        $this->own->update('ai.sources', ['id' => $row['id']], ['extraction_status' => 'pending', 'error_message' => null, 'error_code' => null, 'attempts' => 0, 'alive_at' => null, 'task_id' => $task = Uuid::v4(), 'auto_metadata' => self::json($auto === [] ? new \stdClass : $auto), 'updated_at' => Time::now()]);
        $this->project->studying = true;

        return Reply::json(['message' => 'Re-extraction started', 'task_id' => $task]);
    }

    // ------------------------------------------------------------------ its file, and what was read from it

    private function file(string $place, string $type, string $name, string $end): Reply
    {
        $reply = $this->shelf->open($place) ?? self::bad('No file available', 404);
        $name === '' || str_ends_with(strtolower($name), strtolower($end)) || $name .= $end;
        $plain = trim((string) preg_replace('/[^\x20-\x7e]|["\\\\]/', '_', $name)) ?: 'file';

        // It is somebody's file, so a browser keeps it and never shows it as a page of this address
        return new Reply(200, $reply->body, array_intersect_key($reply->headers, ['content-length' => 1]) + ['content-type' => preg_match('#^[\w.+-]+/[\w.+-]+(;[\x20-\x7e]*)?$#D', $type) ? $type : 'application/octet-stream', 'content-disposition' => "attachment; filename=\"{$plain}\"; filename*=UTF-8''".rawurlencode($name), 'x-content-type-options' => 'nosniff']);
    }

    private function pageTexts(array $row, Request $request): Reply
    {
        $made = json_decode($row['derivatives'] ?: '{}', true) ?: [];
        $places = $made['page_text'] ?? [];
        $page = $request->param('page');
        if ($page !== null && ! preg_match('/^[1-9]\d{0,8}$/D', $page)) {
            self::bad(preg_match('/^-?\d+$/D', $page) ? 'page must be >= 1' : 'page must be an integer');
        }
        if ($places === []) {
            return $page !== null ? self::bad('No page texts available', 404) : Reply::json(['page_texts' => [], 'count' => 0]);
        }
        $page === null || isset($places[(int) $page - 1]) || self::bad("page {$page} not found", 404);
        $text = $this->shelf->read($made['markdown'][0]['storage_path'] ?? '') ?? self::bad('The text of this source is no longer in Storage', 404);
        if ($page !== null) {
            ['start' => $start, 'end' => $end] = $places[(int) $page - 1];

            return Reply::json(['text' => mb_substr($text, $start, $end - $start), 'page' => (int) $page, 'count' => count($places)]);
        }
        // All in one go through the text, since going to each page from its start takes long in a long document
        $all = [];
        $at = 0;
        foreach ($places as ['start' => $start, 'end' => $end]) {
            $gap = mb_substr(substr($text, 0, 16), 0, $start - $at);
            $text = substr($text, strlen($gap));
            $some = mb_substr(substr($text, 0, ($end - $start) * 4), 0, $end - $start);
            $all[] = $some;
            $text = substr($text, strlen($some));
            $at = $end;
        }

        return Reply::json(['page_texts' => $all, 'count' => count($all)]);
    }

    private function derivative(array $row, string $kind, Request $request): Reply
    {
        $index = $request->param('index') ?? '0';
        preg_match('/^\d{1,9}$/D', $index) || self::bad('index must be an integer');
        $made = json_decode($row['derivatives'] ?: '{}', true) ?: [];
        isset($made[$kind]) || self::bad("No {$kind} derivative found", 404);
        $one = $made[$kind][(int) $index] ?? self::bad("Derivative index {$index} out of range", 404);
        if (isset($one['start'])) {
            $text = $this->shelf->read($made['markdown'][0]['storage_path'] ?? '') ?? self::bad('The text of this source is no longer in Storage', 404);

            return new Reply(200, mb_substr($text, $one['start'], $one['end'] - $one['start']), ['content-type' => 'text/plain; charset=utf-8', 'x-content-type-options' => 'nosniff']);
        }
        $reply = $this->shelf->open($one['storage_path'] ?? '') ?? self::bad('Failed to download derivative', 404);

        return new Reply(200, $reply->body, array_intersect_key($reply->headers, ['content-length' => 1]) + ['content-type' => $kind === 'markdown' ? 'text/markdown; charset=utf-8' : 'application/octet-stream', 'x-content-type-options' => 'nosniff']);
    }

    private static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PRESERVE_ZERO_FRACTION);
    }
}
