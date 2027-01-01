<?php

namespace Socket\Core\Storage;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;

/** Clean-up rules of buckets: old versions and unfinished uploads go after some days. */
final class Lifecycle
{
    public function __construct(private Project $project) {}

    public static function check(mixed $value): array
    {
        $rules = is_array($value) ? ($value['rules'] ?? null) : null;
        if (! is_array($rules) || ! array_is_list($rules) || count($rules) > 100) {
            throw new Fail(400, 'invalid_request', 'Send the rules as { "rules": [ ... ] }');
        }
        $clean = [];
        foreach ($rules as $rule) {
            $days = $rule['noncurrentVersionExpiration']['noncurrentDays'] ?? null;
            $keep = $rule['noncurrentVersionExpiration']['newerNoncurrentVersions'] ?? null;
            $expire = $rule['expiration']['days'] ?? null;
            foreach ([$days, $expire, $keep] as $number) {
                if ($number !== null && (! is_int($number) || $number < 1)) {
                    throw new Fail(400, 'invalid_request', 'Days are a whole number above 0');
                }
            }
            if ($days === null && $expire === null) {
                throw new Fail(400, 'invalid_request', 'A rule says after how many days something is deleted');
            }
            $clean[] = array_filter([
                'id' => is_string($rule['id'] ?? null) ? mb_substr($rule['id'], 0, 255) : null, 'status' => ($rule['status'] ?? '') === 'Disabled' ? 'Disabled' : 'Enabled',
                'filter' => (object) (is_string($rule['filter']['prefix'] ?? null) ? ['prefix' => $rule['filter']['prefix']] : []),
                'noncurrentVersionExpiration' => $days === null ? null : ['noncurrentDays' => $days] + ($keep === null ? [] : ['newerNoncurrentVersions' => min(100, $keep)]), 'expiration' => $expire === null ? null : ['days' => $expire],
            ], fn ($part) => $part !== null);
        }

        return ['rules' => $clean];
    }

    /** What a rule would remove now: versions replaced long enough ago, apart from the newest few of each file. @return list<array> */
    public function old(string $bucket, string $prefix, int $days, int $keep, int $limit): array
    {
        return $this->project->db->all($this->project->sql('select id, version, metadata, is_delete_marker from (select id, version, metadata, is_delete_marker, archived_at, name, rank() over (partition by name_hash order by archived_at desc) as place from {storage.object_versions} where bucket_id = ? and archived_at is not null) as x where place > ? and archived_at < ? and name like ? limit '.$limit),
            [$bucket, $keep, Time::in(-86_400 * $days), addcslashes($prefix, '\\%_').'%']);
    }

    public function run(): void
    {
        $own = new Own($this->project);
        $disk = new Disk($this->project);
        $sql = $this->project->sql(...);
        $db = $this->project->db;
        foreach ($own->all('storage.buckets') as $bucket) {
            foreach (Json::arrays($bucket['lifecycle'])['rules'] ?? [] as $rule) {
                if ($rule['status'] !== 'Enabled') {
                    continue;
                }
                $like = addcslashes((string) ($rule['filter']['prefix'] ?? ''), '\\%_').'%';
                $days = $rule['noncurrentVersionExpiration']['noncurrentDays'] ?? null;
                if ($days !== null) {
                    $rows = $this->old($bucket['id'], (string) ($rule['filter']['prefix'] ?? ''), $days, $rule['noncurrentVersionExpiration']['newerNoncurrentVersions'] ?? 0, 1000);
                    if ($rows !== []) {
                        $own->delete('storage.object_versions', ['id' => array_column($rows, 'id')]);
                        $disk->remove(array_column($rows, 'version'));
                    }
                }
                $expire = $rule['expiration']['days'] ?? null;
                if ($expire !== null) {
                    $names = $db->column($sql('select name from {storage.objects} where bucket_id = ? and updated_at < ? and name like ? limit 500'), [$bucket['id'], Time::in(-86_400 * $expire), $like]);
                    (new Objects($this->project))->remove(\Socket\Core\Caller::service(), $bucket['id'], $names);
                }
            }
        }
        foreach ($db->column($sql('select id from {storage.uploads} where expires_at < ? limit 500'), [Time::now()]) as $id) {
            $own->delete('storage.uploads', ['id' => $id]);
            @unlink($disk->folder('uploads').'/'.$id);
        }
        foreach ($db->column($sql('select id from {storage.s3_multipart_uploads} where expires_at < ? limit 100'), [Time::now()]) as $id) {
            S3::forget($this->project, $id);
        }
        $disk->sweep();
    }
}
