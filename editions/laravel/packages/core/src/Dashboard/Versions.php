<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Storage\Buckets;
use Socket\Core\Storage\Disk;
use Socket\Core\Storage\Lifecycle;
use Socket\Core\Storage\Objects;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;

/** Old versions of files, and the rule that removes them, for the storage pages. */
final class Versions
{
    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    private function find(string $id): array
    {
        return (new Buckets($this->project))->find($id) ?? throw Buckets::missing();
    }

    public function bucket(string $id): array
    {
        $bucket = $this->find($id);
        $rules = Json::arrays($bucket['lifecycle'])['rules'] ?? [];
        $one = count($rules) === 1 && $rules[0]['status'] === 'Enabled' && isset($rules[0]['noncurrentVersionExpiration']) ? $rules[0]['noncurrentVersionExpiration'] : null;
        $old = $this->own->all('storage.object_versions', ['bucket_id' => $id]);
        $copies = array_filter($old, fn ($row) => ! (bool) $row['is_delete_marker']);
        $deleted = array_filter($old, fn ($row) => (bool) $row['is_delete_marker'] && $row['archived_at'] === null && ! str_ends_with($row['name'], '.emptyFolderPlaceholder'));

        return ['available' => true, 'status' => $bucket['versioning_status'], 'rule' => $one === null ? null : ['days' => $one['noncurrentDays'], 'keep' => $one['newerNoncurrentVersions'] ?? 0], 'otherRules' => $rules !== [] && $one === null,
            'oldVersions' => ['count' => count($copies), 'bytes' => array_sum(array_map(fn ($row) => (int) (Json::arrays($row['metadata'])['size'] ?? 0), $copies))], 'deletedFiles' => count($deleted), 'lastCleanUp' => null, 'nextCleanUp' => null, 'cleanUpError' => null];
    }

    public function switch(string $id, array $body): array
    {
        if (! is_bool($body['on'] ?? null)) {
            throw new Fail(400, 'invalid_request', '"on" must be true or false');
        }
        $bucket = $this->find($id);
        if ($body['on'] || $bucket['versioning_status'] !== 'DISABLED') {
            (new Buckets($this->project))->update(Caller::service(), $id, ['versioning_status' => $body['on'] ? 'ENABLED' : 'SUSPENDED']);
        }

        return $this->bucket($id);
    }

    /** @return array{days:int,keep:int} */
    private static function parse(array $body): array
    {
        $number = fn (mixed $value) => is_int($value) ? $value : (is_string($value) && ctype_digit($value) ? (int) $value : null);
        $days = $number($body['days'] ?? null);
        $keep = ($body['keep'] ?? '') === '' ? 0 : $number($body['keep']);
        if ($days === null || $days < 1 || $days > 3650) {
            throw new Fail(400, 'invalid_request', 'Days must be a whole number from 1 to 3650');
        }
        if ($keep === null || $keep > 100) {
            throw new Fail(400, 'invalid_request', 'The number of old versions to keep must be a whole number from 0 to 100');
        }

        return ['days' => $days, 'keep' => $keep];
    }

    public function rule(string $id, ?array $body): array
    {
        $rule = $body === null ? null : self::parse($body);
        (new Buckets($this->project))->lifecycle(Caller::service(), $id, $rule === null ? null : ['rules' => [['id' => 'socket-clean-up', 'status' => 'Enabled', 'filter' => new \stdClass, 'noncurrentVersionExpiration' => ['noncurrentDays' => $rule['days']] + ($rule['keep'] > 0 ? ['newerNoncurrentVersions' => $rule['keep']] : [])]]]);

        return $this->bucket($id);
    }

    public function preview(string $id, array $query): array
    {
        $rule = self::parse($query);
        $this->find($id);
        $rows = (new Lifecycle($this->project))->old($id, '', $rule['days'], $rule['keep'], 100_000);
        $copies = array_filter($rows, fn ($row) => ! (bool) $row['is_delete_marker']);

        return ['versions' => count($copies), 'bytes' => array_sum(array_map(fn ($row) => (int) (Json::arrays($row['metadata'])['size'] ?? 0), $copies)), 'lastCopies' => 0];
    }

    public function file(string $id, string $path): array
    {
        $now = $this->own->one('storage.objects', ['bucket_id' => $id, 'name_hash' => Objects::hash($path)]);
        $old = $this->own->all('storage.object_versions', ['bucket_id' => $id, 'name_hash' => Objects::hash($path)]);
        // The newest first: what stands now, then the others by when they were replaced
        usort($old, fn ($a, $b) => ($a['archived_at'] === null ? 0 : 1) <=> ($b['archived_at'] === null ? 0 : 1) ?: strcmp((string) $b['archived_at'], (string) $a['archived_at']));
        $show = fn (array $row, bool $current) => ['versionId' => $row['version'], 'size' => Json::arrays($row['metadata'])['size'] ?? null, 'mimeType' => Json::arrays($row['metadata'])['mimetype'] ?? null, 'createdAt' => Time::zulu($current ? $row['updated_at'] : $row['created_at']), 'replacedAt' => $current ? null : Time::zulu($row['archived_at'] ?? null),
            'current' => $current || ($row['archived_at'] ?? null) === null, 'deletion' => (bool) ($row['is_delete_marker'] ?? false)];

        return ['versions' => array_slice([...($now === null ? [] : [$show($now, true)]), ...array_map(fn ($row) => $show($row, false), $old)], 0, 200), 'more' => count($old) > 199];
    }

    private function version(string $id, string $path, string $version): array
    {
        $row = $path === '' || \Socket\Core\Support\Uuid::normal($version) === null ? null : $this->own->one('storage.object_versions', ['bucket_id' => $id, 'name_hash' => Objects::hash($path), 'version' => $version]);

        return $row ?? throw new Fail(404, 'not_found', 'This version no longer exists. It may have been cleaned up.');
    }

    public function remove(string $id, string $path, string $version): array
    {
        $row = $this->version($id, $path, $version);
        $this->own->delete('storage.object_versions', ['id' => $row['id']]);
        (new Disk($this->project))->remove([$row['version']]);

        return ['removed' => true];
    }

    public function restore(string $id, string $path, string $version): array
    {
        if ($this->find($id)['versioning_status'] !== 'ENABLED') {
            throw new Fail(409, 'paused', 'Old versions are paused for this bucket, so bringing back a copy would replace the current file for good. Turn them on again first.');
        }
        if ((bool) $this->version($id, $path, $version)['is_delete_marker']) {
            throw new Fail(400, 'invalid_request', 'This entry records a deletion. It holds no copy of the file.');
        }
        (new Objects($this->project))->copy(Caller::service(), $id, $path, $id, $path, true, $version, null, null);

        return ['restored' => true];
    }

    public function download(string $id, string $path, string $version): Reply
    {
        $now = $this->own->one('storage.objects', ['bucket_id' => $id, 'name_hash' => Objects::hash($path), 'version' => $version]);
        $row = $now ?? $this->version($id, $path, $version);
        [$size, $print] = (new Disk($this->project))->open($row['version'], (int) (Json::arrays($row['metadata'])['size'] ?? 0)) ?? throw Objects::missing();

        return new Reply(200, fn () => $size > 0 && $print(0, $size), ['content-type' => 'application/octet-stream', 'content-disposition' => "attachment; filename*=UTF-8''".rawurlencode(basename($path)), 'content-security-policy' => "default-src 'none'; sandbox", 'cache-control' => 'no-store', 'content-length' => (string) $size]);
    }

    public function deleted(string $id, string $search, string $after): array
    {
        $rows = array_filter($this->own->all('storage.object_versions', ['bucket_id' => $id, 'is_delete_marker' => true, 'archived_at' => null], 'name'), fn ($row) => ! str_ends_with($row['name'], '.emptyFolderPlaceholder') && strcmp($row['name'], $after) > 0 && ($search === '' || stripos($row['name'], $search) !== false));
        $page = array_slice(array_values($rows), 0, 50);
        $files = array_map(function (array $marker) use ($id) {
            $copies = $this->own->all('storage.object_versions', ['bucket_id' => $id, 'name_hash' => $marker['name_hash'], 'is_delete_marker' => false], 'archived_at');
            $copy = end($copies) ?: null;

            return ['path' => $marker['name'], 'deletedAt' => Time::zulu($marker['created_at']), 'versionId' => $copy['version'] ?? null, 'size' => $copy === null ? null : (Json::arrays($copy['metadata'])['size'] ?? null)];
        }, $page);

        return ['files' => $files, 'next' => count($rows) > 50 ? end($files)['path'] : null];
    }
}
