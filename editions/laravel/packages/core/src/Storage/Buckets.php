<?php

namespace Socket\Core\Storage;

use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;

final class Buckets
{
    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    public static function missing(): Fail
    {
        return new Fail(404, 'Bucket not found', 'Bucket not found');
    }

    public function find(string $id): ?array
    {
        return $this->own->one('storage.buckets', ['id' => $id]);
    }

    /** @return ?list<string> */
    public static function types(array $bucket): ?array
    {
        $value = $bucket['allowed_mime_types'];

        return $value === null ? null : (str_starts_with($value, '{') ? Values::parseArray($value) : Json::arrays($value));
    }

    public static function show(array $bucket): array
    {
        return [
            'id' => $bucket['id'], 'name' => $bucket['name'], 'owner' => $bucket['owner'] ?? '', 'public' => (bool) $bucket['public'], 'type' => $bucket['type'],
            'file_size_limit' => $bucket['file_size_limit'] === null ? null : (int) $bucket['file_size_limit'], 'allowed_mime_types' => self::types($bucket),
            'versioning_status' => $bucket['versioning_status'], 'created_at' => Time::zulu($bucket['created_at']), 'updated_at' => Time::zulu($bucket['updated_at']),
        ];
    }

    /** The buckets a caller may see. @return list<array> */
    public function visible(Caller $caller, ?string $id = null): array
    {
        if ($caller->isService()) {
            $rows = $this->own->all('storage.buckets', $id === null ? [] : ['id' => $id], 'name');
        } else {
            $found = $this->project->engine()->cells($caller, 'select t.id from storage.buckets as t'.($id === null ? '' : ' where t.id = '.Literal::text($id)).' order by t.id', ['id']);
            $ids = array_map(fn ($row) => json_decode($row['id']), $found);
            $rows = $ids === [] ? [] : $this->own->all('storage.buckets', ['id' => $ids], 'name');
        }

        return $rows;
    }

    /** "50MB", 1024 or null. */
    private static function size(mixed $value): ?int
    {
        if ($value === null || $value === '' || $value === 0) {
            return null;
        }
        if (is_int($value) && $value > 0) {
            return $value;
        }
        if (is_string($value) && preg_match('/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i', $value, $m)) {
            return (int) ($m[1] * ['B' => 1, 'KB' => 1024, 'MB' => 1024 ** 2, 'GB' => 1024 ** 3][strtoupper($m[2] ?? 'B')]);
        }
        throw new Fail(400, 'invalid_file_size_limit', 'Invalid file size format, hint: use 20GB / 20MB / 30KB / 3B');
    }

    /** What a request may set on a bucket */
    private function fields(array $body): array
    {
        $set = [];
        if (array_key_exists('public', $body)) {
            $set['public'] = $body['public'] === true;
        }
        if (array_key_exists('file_size_limit', $body)) {
            $set['file_size_limit'] = self::size($body['file_size_limit']);
        }
        if (array_key_exists('allowed_mime_types', $body)) {
            $types = $body['allowed_mime_types'];
            if (is_array($types)) {
                foreach ($types as $type) {
                    if (! is_string($type) || ! preg_match('#^([\w.+-]+|\*)/([\w.+*-]+)$#', $type)) {
                        throw new Fail(415, 'invalid_mime_type', 'mime type '.(is_string($type) ? $type : '').' is not supported');
                    }
                }
            }
            $set['allowed_mime_types'] = is_array($types) && $types !== [] ? ($this->project->db->mysql ? Json::encode(array_values($types)) : Values::arrayText(array_values($types))) : null;
        }
        if (isset($body['versioning_status'])) {
            if (! in_array($body['versioning_status'], ['ENABLED', 'SUSPENDED', 'DISABLED'], true)) {
                throw new Fail(400, 'invalid_request', 'versioning_status is ENABLED or SUSPENDED');
            }
            $set['versioning_status'] = $body['versioning_status'];
        }

        return $set;
    }

    public function create(Caller $caller, array $body): array
    {
        $id = $body['id'] ?? $body['name'] ?? '';
        if (! is_string($id) || ! preg_match("/^[\\w!.*'() &\$@=;:+,?-]{1,100}\$/u", $id) || trim($id) !== $id || in_array($id, ['.', '..'], true)) {
            throw new Fail(400, 'Invalid Input', 'Bucket name invalid');
        }
        if ($this->find($id) !== null) {
            throw new Fail(409, 'Duplicate', 'The resource already exists');
        }
        $row = ['id' => $id, 'name' => is_string($body['name'] ?? null) ? $body['name'] : $id, 'owner_id' => $caller->id()] + $this->fields($body);
        $this->mayChange($caller, 'insert', $row);
        $this->own->insert('storage.buckets', $row);

        return ['name' => $id];
    }

    /** Buckets are the owner's. An app may open them to its users with a policy. */
    private function mayChange(Caller $caller, string $action, array $row): void
    {
        if ($caller->isService()) {
            return;
        }
        $engine = $this->project->engine();
        $table = $this->project->catalog()->find('storage', 'buckets');
        try {
            $this->project->db->transaction(function () use ($engine, $caller, $table, $action, $row) {
                $values = array_map(fn ($value) => $value, array_intersect_key($row, array_flip(['id', 'name', 'public', 'owner_id'])));
                $touched = match ($action) {
                    'insert' => count($engine->insert($caller, $table, [$values], array_keys($values), null, true, false)),
                    'update' => count($engine->update($caller, $table, 't.id = '.Literal::text($row['id']), ['updated_at' => Time::json(Time::now())], false)),
                    'delete' => $engine->delete($caller, $table, 't.id = '.Literal::text($row['id'])),
                };
                throw new Tried($touched);
            });
        } catch (Tried $done) {
            if ($done->count === 0) {
                throw Objects::denied();
            }
        } catch (SqlError|DbError $error) {
            throw $error->sqlstate === '42501' ? Objects::denied() : $error;
        }
    }

    public function update(Caller $caller, string $id, array $body): void
    {
        $bucket = $this->find($id) ?? throw self::missing();
        $this->mayChange($caller, 'update', $bucket);
        $set = $this->fields($body);
        if (($set['versioning_status'] ?? '') === 'DISABLED' && $bucket['versioning_status'] !== 'DISABLED') {
            throw new Fail(400, 'invalid_request', 'Versions cannot be switched off once they are on. Use SUSPENDED.');
        }
        $this->own->update('storage.buckets', ['id' => $id], $set + ['updated_at' => Time::now()]);
    }

    public function lifecycle(Caller $caller, string $id, mixed $rules): void
    {
        $bucket = $this->find($id) ?? throw self::missing();
        $this->mayChange($caller, 'update', $bucket);
        $this->own->update('storage.buckets', ['id' => $id], ['lifecycle' => $rules === null ? null : Json::encode($rules), 'updated_at' => Time::now()]);
    }

    public function delete(Caller $caller, string $id): void
    {
        $bucket = $this->find($id) ?? throw self::missing();
        $this->mayChange($caller, 'delete', $bucket);
        if ($this->own->one('storage.objects', ['bucket_id' => $id]) !== null || $this->own->one('storage.object_versions', ['bucket_id' => $id]) !== null) {
            throw new Fail(409, 'InvalidRequest', 'The bucket you tried to delete is not empty');
        }
        $this->own->delete('storage.uploads', ['bucket_id' => $id]);
        $this->own->delete('storage.buckets', ['id' => $id]);
    }

    public function empty(Caller $caller, string $id): void
    {
        $bucket = $this->find($id) ?? throw self::missing();
        if (! $caller->isService()) {
            throw new Fail(403, 'Unauthorized', 'Only the service key empties a bucket');
        }
        $disk = new Disk($this->project);
        foreach (['storage.objects', 'storage.object_versions'] as $table) {
            do {
                $rows = $this->project->db->all($this->project->sql("select id, version from {{$table}} where bucket_id = ? limit 500"), [$bucket['id']]);
                if ($rows !== []) {
                    $this->own->delete($table, ['id' => array_column($rows, 'id')]);
                    $disk->remove(array_column($rows, 'version'));
                }
            } while (count($rows) === 500);
        }
    }
}
