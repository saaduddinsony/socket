<?php

namespace Socket\Core\Pl;

use Socket\Core\Data\Rows;
use Socket\Core\Support\Json;

/** Trigger functions that come with Supabase projects: moddatetime and database webhooks. */
final class Hooks
{
    /** @return array|null|false the row, null, or false when there is no such function */
    public static function run(Rows $rows, string $name, array $trigger, array $table, string $event, ?array $new, ?array $old): array|null|false
    {
        $bare = substr($name, strpos($name, '.') + 1);
        if ($bare === 'moddatetime' && $new !== null) {
            $column = $trigger['args'][0] ?? 'updated_at';
            if (isset($table['columns'][$column])) {
                $new[$column] = $rows->now();
            }

            return $new;
        }
        if ($name === 'supabase_functions.http_request') {
            [$url, $method, $headers, $params, $timeout] = array_pad($trigger['args'], 5, null);
            $payload = '{"type":'.Json::encode(strtoupper($event)).',"table":'.Json::encode($table['name']).',"schema":'.Json::encode($table['schema'])
                .',"record":'.($new === null ? 'null' : Rows::rowJson($table, $new)).',"old_record":'.($old === null ? 'null' : Rows::rowJson($table, $old)).'}';
            $rows->project->queued = true;
            $rows->db->run($rows->project->sql('insert into {net.http_request_queue} (method, url, headers, body, timeout_milliseconds, created_at, tries) values (?, ?, ?, ?, ?, ?, 0)'), [
                strtoupper($method ?: 'POST'), (string) $url, $headers ?: '{}', $payload, (int) ($timeout ?: 5000), $rows->now(),
            ]);

            return $new ?? $old;
        }

        return false;
    }
}
