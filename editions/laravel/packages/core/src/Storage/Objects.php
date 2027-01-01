<?php

namespace Socket\Core\Storage;

use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Engine\Engine;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** The rows that describe files. Every read and change by an app asks the policies on storage.objects. */
final class Objects
{
    private const SHOWN = ['id', 'bucket_id', 'name', 'owner', 'owner_id', 'version', 'metadata', 'user_metadata', 'created_at', 'updated_at', 'last_accessed_at'];

    private Own $own;

    private Engine $engine;

    private Disk $disk;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
        $this->engine = $project->engine();
        $this->disk = new Disk($project);
    }

    public static function missing(): Fail
    {
        return new Fail(404, 'not_found', 'Object not found');
    }

    public static function denied(): Fail
    {
        return new Fail(403, 'Unauthorized', 'new row violates row-level security policy');
    }

    public static function name(string $name): string
    {
        $name = trim($name, '/');
        $parts = explode('/', $name);
        if ($name === '' || strlen($name) > 1024 || ! mb_check_encoding($name, 'UTF-8') || ! preg_match("#^[\\p{L}\\p{M}\\p{N}_/!.*'() &\$@=;:+,?\\[\\]{}~%\\#\\-\"|^`<>\\\\]*\$#u", $name)
            || preg_match('/[\x00-\x1f\x7f]/', $name) || in_array('..', $parts, true) || in_array('.', $parts, true) || in_array('', $parts, true)) {
            throw new Fail(400, 'InvalidKey', "Invalid key: {$name}");
        }

        return $name;
    }

    public static function hash(string $name): string
    {
        return hash('sha256', $name);
    }

    private function table(): array
    {
        return $this->project->catalog()->find('storage', 'objects');
    }

    private static function pick(string $bucket, string $name): string
    {
        return 't.bucket_id = '.Literal::text($bucket).' and t.name_hash = '.Literal::text(self::hash($name));
    }

    /** The file as it is, whoever asks */
    public function there(string $bucket, string $name): ?array
    {
        return $this->own->one('storage.objects', ['bucket_id' => $bucket, 'name_hash' => self::hash($name)]);
    }

    /** The file, when the caller may read it */
    public function find(Caller $caller, string $bucket, string $name): ?array
    {
        if ($caller->isService()) {
            return $this->there($bucket, $name);
        }
        try {
            $rows = $this->engine->cells($caller, 'select t.id from storage.objects as t where '.self::pick($bucket, $name), ['id']);
        } catch (SqlError|DbError $error) {
            throw $this->explain($error);
        }

        return $rows === [] ? null : $this->there($bucket, $name);
    }

    private function explain(SqlError|DbError $error): Fail
    {
        if ($error->sqlstate === '42501') {
            return new Fail(403, 'Unauthorized', $error->getMessage());
        }
        $this->project->host?->log('storage', 'error', $error->getMessage(), ['code' => $error->sqlstate]);

        return new Fail(500, 'DatabaseError', 'A policy on storage.objects failed: '.$error->getMessage());
    }

    public static function show(array $row): array
    {
        $shown = array_intersect_key($row, array_flip(self::SHOWN));
        foreach (['metadata', 'user_metadata'] as $field) {
            $shown[$field] = ($shown[$field] ?? null) === null ? null : Json::decode($shown[$field]);
        }
        foreach (['created_at', 'updated_at', 'last_accessed_at'] as $field) {
            $shown[$field] = Time::zulu($shown[$field] ?? null);
        }

        return $shown;
    }

    /** Whether the caller may put a file here. Asked before the bytes arrive, where that saves work. */
    public function mayWrite(Caller $caller, string $bucket, string $name, bool $upsert): void
    {
        try {
            $this->project->db->transaction(function () use ($caller, $bucket, $name, $upsert) {
                $this->write($caller, $bucket, $name, Uuid::v4(), ['size' => 0], null, $upsert, true);
                throw new Tried(1);
            });
        } catch (Tried) {
        }
    }

    /**
     * Writes the row of a file whose bytes are in place already.
     *
     * @return array the row
     */
    public function write(Caller $caller, string $bucket, string $name, string $version, array $metadata, mixed $userMetadata, bool $upsert, bool $trial = false, string $place = 'disk'): array
    {
        $home = (new Buckets($this->project))->find($bucket) ?? throw Buckets::missing();

        return $this->project->db->transaction(function () use ($caller, $home, $bucket, $name, $version, $metadata, $userMetadata, $upsert, $trial, $place) {
            $there = $this->project->db->one($this->project->sql('select * from {storage.objects} where bucket_id = ? and name_hash = ? for update'), [$bucket, self::hash($name)]);
            if ($there !== null && ! $upsert) {
                throw new Fail(409, 'Duplicate', 'The resource already exists');
            }
            $now = Time::json(Time::now());
            $values = ['version' => $version, 'metadata' => $metadata, 'user_metadata' => $userMetadata, 'owner' => $caller->id(), 'owner_id' => $caller->claims['sub'] ?? null, 'updated_at' => $now, 'last_accessed_at' => $now, 'place' => $place];
            try {
                if ($there === null) {
                    $row = ['id' => Uuid::v4(), 'bucket_id' => $bucket, 'name' => $name, 'name_hash' => self::hash($name)] + $values;
                    $this->engine->insert($caller, $this->table(), [$row], array_keys($row), null, true);
                } elseif ($this->engine->update($caller, $this->table(), self::pick($bucket, $name), $values) === []) {
                    throw self::denied();
                }
            } catch (SqlError|DbError $error) {
                if ($error->sqlstate === '23505') {
                    throw new Fail(409, 'Duplicate', 'The resource already exists');
                }
                throw $this->explain($error);
            }
            if (! $trial) {
                if ($there !== null) {
                    $this->retire($home, $there);
                }
                $this->own->update('storage.object_versions', ['bucket_id' => $bucket, 'name_hash' => self::hash($name), 'archived_at' => null], ['archived_at' => Time::now()]);
            }

            return $trial ? [] : $this->there($bucket, $name);
        });
    }

    /** Keeps what a file was, or lets it go */
    private function retire(array $bucket, array $row): void
    {
        if ($bucket['versioning_status'] !== 'ENABLED') {
            $this->disk->remove([$row['version']]);

            return;
        }
        $this->own->insert('storage.object_versions', [
            'id' => Uuid::v4(), 'object_id' => $row['id'], 'bucket_id' => $row['bucket_id'], 'name' => $row['name'], 'name_hash' => $row['name_hash'], 'owner_id' => $row['owner_id'], 'version' => $row['version'],
            'metadata' => $row['metadata'], 'user_metadata' => $row['user_metadata'], 'place' => $row['place'], 'created_at' => $row['updated_at'], 'updated_at' => $row['updated_at'], 'archived_at' => Time::now(),
        ]);
    }

    /** @param list<string> $names @return list<array> the files that are gone */
    public function remove(Caller $caller, string $bucket, array $names): array
    {
        $home = (new Buckets($this->project))->find($bucket) ?? throw Buckets::missing();
        $hashes = array_values(array_unique(array_map(self::hash(...), $names)));
        if ($hashes === []) {
            return [];
        }

        return $this->project->db->transaction(function () use ($caller, $home, $bucket, $hashes) {
            $rows = array_column($this->own->all('storage.objects', ['bucket_id' => $bucket, 'name_hash' => $hashes]), null, 'id');
            $gone = [];
            try {
                $this->engine->delete($caller, $this->table(), 't.bucket_id = '.Literal::text($bucket).' and t.name_hash in ('.implode(', ', array_map(Literal::text(...), $hashes)).')', function (array $keys) use (&$gone, $rows) {
                    foreach ($keys as $key) {
                        $gone[] = $rows[$key['id']];
                    }
                });
            } catch (SqlError|DbError $error) {
                throw $this->explain($error);
            }
            foreach ($gone as $row) {
                $this->retire($home, $row);
                if ($home['versioning_status'] === 'ENABLED') {
                    $this->own->update('storage.object_versions', ['bucket_id' => $bucket, 'name_hash' => $row['name_hash'], 'archived_at' => null], ['archived_at' => Time::now()]);
                    $this->own->insert('storage.object_versions', ['id' => Uuid::v4(), 'object_id' => $row['id'], 'bucket_id' => $bucket, 'name' => $row['name'], 'name_hash' => $row['name_hash'], 'owner_id' => $caller->claims['sub'] ?? null, 'version' => Uuid::v4(), 'is_delete_marker' => true]);
                }
            }

            return $gone;
        });
    }

    public function move(Caller $caller, string $bucket, string $from, string $toBucket, string $to): array
    {
        $row = $this->find($caller, $bucket, $from) ?? throw self::missing();
        (new Buckets($this->project))->find($toBucket) ?? throw Buckets::missing();

        return $this->project->db->transaction(function () use ($caller, $bucket, $from, $toBucket, $to, $row) {
            if ($this->there($toBucket, $to) !== null) {
                throw new Fail(409, 'Duplicate', 'The resource already exists');
            }
            try {
                $changed = $this->engine->update($caller, $this->table(), self::pick($bucket, $from), ['bucket_id' => $toBucket, 'name' => $to, 'name_hash' => self::hash($to), 'updated_at' => Time::json(Time::now())]);
            } catch (SqlError|DbError $error) {
                throw $this->explain($error);
            }

            return $changed === [] ? throw self::denied() : $row;
        });
    }

    public function copy(Caller $caller, string $bucket, string $from, string $toBucket, string $to, bool $upsert, ?string $versionId, ?array $metadata, mixed $userMetadata): array
    {
        $row = $this->find($caller, $bucket, $from);
        if ($versionId !== null && $versionId !== ($row['version'] ?? null)) {
            // An old version is for whoever may read the file as it is now, and for the owner
            if ($row === null && ! $caller->isService()) {
                throw self::missing();
            }
            $row = Uuid::normal($versionId) === null ? null : $this->own->one('storage.object_versions', ['bucket_id' => $bucket, 'name_hash' => self::hash($from), 'version' => $versionId, 'is_delete_marker' => false]);
        }
        $row ?? throw self::missing();
        $this->mayWrite($caller, $toBucket, $to, $upsert);
        $version = Uuid::v4();
        $place = $this->disk->copy($row['version'], $version);
        try {
            return $this->write($caller, $toBucket, $to, $version, $metadata ?? Json::arrays($row['metadata']), $userMetadata ?? ($row['user_metadata'] === null ? null : Json::decode($row['user_metadata'])), $upsert, place: $place);
        } catch (\Throwable $error) {
            $this->disk->undo($version);
            throw $error;
        }
    }

    // ------------------------------------------------------------------ lists

    private static function like(string $text): string
    {
        return Literal::text(addcslashes($text, '\\%_').'%');
    }

    /** Files and folders right under a prefix, as list() of supabase-js shows them */
    public function list(Caller $caller, string $bucket, array $body): array
    {
        $prefix = is_string($body['prefix'] ?? null) ? ltrim($body['prefix'], '/') : '';
        if ($prefix !== '' && ! str_ends_with($prefix, '/')) {
            $prefix .= '/';
        }
        $limit = min(1000, max(1, (int) ($body['limit'] ?? 100)));
        $offset = max(0, (int) ($body['offset'] ?? 0));
        $sort = is_array($body['sortBy'] ?? null) ? $body['sortBy'] : [];
        $column = in_array($sort['column'] ?? '', ['name', 'created_at', 'updated_at', 'last_accessed_at'], true) ? $sort['column'] : 'name';
        $desc = strtolower((string) ($sort['order'] ?? 'asc')) === 'desc' ? ' desc' : '';
        $rest = 'substr(t.name, '.(mb_strlen($prefix) + 1).')';
        $search = is_string($body['search'] ?? null) ? $body['search'] : '';
        $where = 't.bucket_id = '.Literal::text($bucket).($prefix === '' ? '' : ' and t.name like '.self::like($prefix)).($search === '' ? '' : " and {$rest} ilike ".self::like($search));
        $by = $column === 'name' ? 'x.entry' : 'max(x.moment)';
        $sql = "select x.entry as entry, x.folder as folder from (select split_part({$rest}, '/', 1) as entry, (strpos({$rest}, '/') > 0) as folder, t.{$column} as moment from storage.objects as t where {$where}) as x group by x.entry, x.folder order by x.folder desc, {$by}{$desc}, x.entry limit {$limit} offset {$offset}";
        try {
            $entries = array_map(fn ($row) => array_map(json_decode(...), $row), $this->engine->cells($caller, $sql, ['entry', 'folder']));
        } catch (SqlError|DbError $error) {
            throw $this->explain($error);
        }
        $names = array_map(fn ($entry) => $prefix.$entry['entry'], array_filter($entries, fn ($entry) => ! $entry['folder']));
        $rows = $names === [] ? [] : array_column($this->own->all('storage.objects', ['bucket_id' => $bucket, 'name_hash' => array_values(array_map(fn ($one) => self::hash($one), $names))]), null, 'name');
        $list = [];
        foreach ($entries as $entry) {
            if ($entry['folder']) {
                $list[] = ['name' => $entry['entry'], 'id' => null, 'updated_at' => null, 'created_at' => null, 'last_accessed_at' => null, 'metadata' => null];
            } elseif (isset($rows[$prefix.$entry['entry']])) {
                $row = self::show($rows[$prefix.$entry['entry']]);
                $list[] = ['name' => $entry['entry']] + array_intersect_key($row, array_flip(['id', 'updated_at', 'created_at', 'last_accessed_at', 'metadata']));
            }
        }

        return $list;
    }

    /**
     * The files under a prefix by the letters of their names, whatever order the database has for words. With a
     * delimiter, those that share what comes before it are one folder.
     *
     * @return array{0:list<array{folder?:string,id?:string,name?:string}>,1:bool} and whether there are more
     */
    public function walk(Caller $caller, string $bucket, string $prefix, string $after, int $limit, string $delimiter): array
    {
        $name = 't.name collate "C"';
        $where = 't.bucket_id = '.Literal::text($bucket).($prefix === '' ? '' : " and ({$name}) like ".self::like($prefix));
        $found = [];
        $folder = null;
        $last = $after;
        try {
            do {
                $rows = $this->engine->cells($caller, "select t.id as id, t.name as name from storage.objects as t where {$where}".($last === '' ? '' : " and ({$name}) > ".Literal::text($last))." order by {$name} limit ".($limit + 1), ['id', 'name']);
                foreach ($rows as $row) {
                    $last = json_decode($row['name']);
                    if ($folder !== null && str_starts_with($last, $folder)) {
                        continue;
                    }
                    $at = $delimiter === '' ? false : strpos($last, $delimiter, strlen($prefix));
                    $folder = $at === false ? null : substr($last, 0, $at + strlen($delimiter));
                    $found[] = $folder === null ? ['id' => json_decode($row['id']), 'name' => $last] : ['folder' => $folder];
                    if (count($found) > $limit) {
                        break 2;
                    }
                }
                // The next look skips what else lies in the folder that this one ended in
                $last = $folder === null ? $last : $folder.self::END;
            } while (count($rows) > $limit);
        } catch (SqlError|DbError $error) {
            throw $this->explain($error);
        }

        return [array_slice($found, 0, $limit), count($found) > $limit];
    }

    /** After every name in a folder */
    public const END = "\u{10FFFF}";

    /** The newer list: by cursor, with folders on request, and with old versions for the owner */
    public function listV2(Caller $caller, string $bucket, array $body): array
    {
        $prefix = is_string($body['prefix'] ?? null) ? ltrim($body['prefix'], '/') : '';
        $limit = min(1000, max(1, (int) ($body['limit'] ?? 1000)));
        $after = is_string($body['cursor'] ?? null) ? (string) base64_decode($body['cursor'], true) : '';
        $exact = ($body['exactMatch'] ?? false) === true;
        $folders = ($body['with_delimiter'] ?? false) === true;
        if ($exact) {
            $row = $this->find($caller, $bucket, $prefix);
            [$found, $more] = [$row === null ? [] : [['id' => $row['id'], 'name' => $row['name']]], false];
        } else {
            [$found, $more] = $this->walk($caller, $bucket, $prefix, $after, $limit, $folders ? '/' : '');
        }
        $ids = array_values(array_filter(array_column($found, 'id')));
        $rows = $ids === [] ? [] : array_column($this->own->all('storage.objects', ['id' => $ids]), null, 'id');
        $objects = [];
        foreach ($found as $item) {
            if (isset($item['id'], $rows[$item['id']])) {
                $objects[] = self::version($rows[$item['id']]);
            }
        }
        if ($caller->isService() && (($body['noncurrentVersions'] ?? '') === 'include' || ($body['deleteMarkers'] ?? '') === 'include')) {
            $old = $this->project->db->all($this->project->sql('select * from {storage.object_versions} where bucket_id = ? and '.($exact ? 'name_hash = ?' : 'name like ?').' order by created_at desc limit 1000'), [$bucket, $exact ? self::hash($prefix) : addcslashes($prefix, '\\%_').'%']);
            foreach ($old as $row) {
                if ((bool) $row['is_delete_marker'] ? ($body['deleteMarkers'] ?? '') === 'include' : ($body['noncurrentVersions'] ?? '') === 'include') {
                    $objects[] = self::version($row);
                }
            }
            // The newest of each file first
            usort($objects, fn ($a, $b) => strcmp($a['key'], $b['key']) ?: ($a['archived_at'] === null ? 0 : 1) <=> ($b['archived_at'] === null ? 0 : 1) ?: strcmp((string) $b['archived_at'], (string) $a['archived_at']));
        }
        $end = end($found);

        return ['hasNext' => $more, 'nextCursor' => $more && $end !== false ? base64_encode(isset($end['folder']) ? $end['folder'].self::END : $end['name']) : null,
            'folders' => array_values(array_map(fn ($item) => ['key' => rtrim($item['folder'], '/'), 'name' => $item['folder']], array_filter($found, fn ($item) => isset($item['folder'])))), 'objects' => $objects];
    }

    private static function version(array $row): array
    {
        $old = array_key_exists('archived_at', $row);

        return ['id' => $row['id'], 'key' => $row['name'], 'name' => $row['name'], 'version' => $row['version'], 'updated_at' => Time::zulu($row['updated_at']), 'created_at' => Time::zulu($row['created_at']), 'last_accessed_at' => Time::zulu($row['last_accessed_at'] ?? $row['updated_at']),
            'metadata' => $row['metadata'] === null ? null : Json::decode($row['metadata']), 'is_delete_marker' => $old && (bool) $row['is_delete_marker'], 'archived_at' => $old ? Time::zulu($row['archived_at']) : null];
    }
}
