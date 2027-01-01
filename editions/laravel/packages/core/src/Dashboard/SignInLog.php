<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** What happened to a project's users: sign-ins, new accounts, changed passwords and the like */
final class SignInLog
{
    private const PAGE = 50;

    /** An app that is open all day writes little else */
    private const REFRESHES = ['token_refreshed', 'token_revoked'];

    public static function page(Project $project, callable $param): array
    {
        $given = fn (string $name) => is_string($param($name)) ? trim($param($name)) : '';
        // The servers differ in the character set of what they take out of JSON
        $value = fn (string $path) => $project->db->mysql ? "convert(json_unquote(json_extract(payload, '$.".str_replace(' ', '.', $path)."')) using utf8mb4) collate utf8mb4_bin" : "payload #>> '{".str_replace(' ', ',', $path)."}'";
        $where = ['1 = 1'];
        $with = [];
        $action = $given('action');
        if ($action !== '') {
            preg_match('/^[a-z_]{1,64}$/D', $action) || throw new Fail(400, 'refused', 'This is not an action of the Auth service');
            $where[] = $value('action').' = ?';
            $with[] = $action;
        } elseif ($given('refreshes') === 'hide') {
            $where[] = "coalesce({$value('action')}, '') not in (?, ?)";
            array_push($with, ...self::REFRESHES);
        }
        if (($search = mb_strtolower(mb_substr($given('search'), 0, 200))) !== '') {
            $like = '%'.preg_replace('/[!%_]/', '!$0', $search).'%';
            $columns = [$value('actor_username'), $value('actor_name'), $value('traits user_email'), $value('traits user_phone'), 'ip_address'];
            $where[] = '('.implode(' or ', array_map(fn ($column) => "lower({$column}) like ? escape '!'", $columns))." or {$value('actor_id')} = ?)";
            array_push($with, ...array_fill(0, count($columns), $like), ...[$search]);
        }
        if ($given('before_at') !== '' || $given('before_id') !== '') {
            [$at, $id] = [Time::parse($given('before_at')), Uuid::normal($given('before_id'))];
            $at !== null && $id !== null || throw new Fail(400, 'refused', 'Not a page');
            $where[] = '(created_at < ? or (created_at = ? and id < ?))';
            array_push($with, $at, $at, $id);
        }
        $rows = $project->db->all($project->sql('select * from {auth.audit_log_entries} where '.implode(' and ', $where).' order by created_at desc, id desc limit '.(self::PAGE + 1)), $with);

        return ['entries' => array_map(self::show(...), array_slice($rows, 0, self::PAGE)), 'more' => count($rows) > self::PAGE];
    }

    private static function show(array $row): array
    {
        $payload = Json::decode($row['payload'] ?? '{}');
        $payload = json_decode(json_encode($payload), true) ?: [];
        $first = function (mixed ...$values): ?string {
            foreach ($values as $value) {
                if (is_string($value) && $value !== '') {
                    return $value;
                }
            }

            return null;
        };
        $traits = is_array($payload['traits'] ?? null) ? $payload['traits'] : [];
        $actor = $first($payload['actor_username'] ?? null, $payload['actor_name'] ?? null);
        $about = $first($traits['user_email'] ?? null, $traits['user_phone'] ?? null);

        return [
            'id' => $row['id'], 'at' => Time::zulu($row['created_at']), 'action' => $first($payload['action'] ?? null) ?? '',
            'actorId' => ($payload['actor_id'] ?? Uuid::NIL) === Uuid::NIL ? null : $payload['actor_id'], 'actor' => $actor,
            // Only worth a mention when it is somebody else
            'about' => $about === $actor ? null : $about, 'provider' => $first($traits['provider'] ?? null), 'ip' => $first($row['ip_address'] ?? null), 'payload' => $payload === [] ? new \stdClass : $payload,
        ];
    }
}
