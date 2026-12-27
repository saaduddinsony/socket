<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Db\DbError;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Sql\SqlError;

/** SQL from the dashboard: the editor's, and what the pages send to show and change things. */
final class Query
{
    public function __construct(private Project $project, private Who $who) {}

    public function run(string $sql): Reply
    {
        if ($this->project->db->mysql && str_contains($sql, 'pg_temp.count_estimate(') && preg_match('/else \(((?:select count).*)\)\s+end as count/is', $sql, $m)) {
            // The pages ask Postgres for an estimate of a large table. Here the rows are counted.
            $sql = "select ({$m[1]}) as count, false as is_estimate";
        }
        try {
            $engine = $this->project->engine();
            $before = $this->project->catalog()->version;
            if ($this->who->atLeast(Who::DEVELOPER)) {
                $done = $engine->script($sql);
            } else {
                // Somebody who may only look gets a transaction that cannot write
                $done = $engine->transaction(fn () => $engine->script($sql), true);
            }
            $rows = [];
            foreach (array_reverse($done['results']) as $result) {
                if (($result['rows'] ?? []) !== []) {
                    $rows = $result['rows'];
                    break;
                }
            }
            $headers = ['x-socket-schema' => (string) $this->project->catalog()->version];
            if ($done['notes'] !== []) {
                $headers['x-socket-notes'] = rawurlencode(implode("\n", array_slice($done['notes'], 0, 5)));
            }

            return Reply::json($rows, 200, $headers);
        } catch (SqlError|DbError $error) {
            $text = "ERROR:  {$error->sqlstate}: {$error->getMessage()}".($error->details === null ? '' : "\nDETAIL:  {$error->details}").(($error->hint ?? null) === null ? '' : "\nHINT:  {$error->hint}");

            return Reply::json(['message' => $error->getMessage(), 'code' => $error->sqlstate, 'formattedError' => $text, 'error' => $text], 400);
        }
    }
}
