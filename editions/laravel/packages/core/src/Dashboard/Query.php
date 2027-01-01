<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Db\DbError;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Sql\Unsupported;
use Socket\Core\Support\Outside;

/** SQL from the dashboard: the editor's, and what the pages send to show and change things. */
final class Query
{
    public function __construct(private Project $project, private Who $who) {}

    public function run(string $sql): Reply
    {
        $looks = ! $this->who->atLeast(Who::DEVELOPER);
        if (($looks || $this->project->db->mysql) && str_contains($sql, 'pg_temp.count_estimate(') && preg_match('/else \(((?:select count).*)\)\s+end as count/is', $sql, $m)) {
            // The pages ask Postgres for an estimate of a large table. Here the rows are counted.
            $sql = "select ({$m[1]}) as count, false as is_estimate";
        }
        // The form for a webhook sends one of these. Told here, its maker need not look for a reason later.
        if (preg_match_all('/supabase_functions["\']?\s*\.\s*["\']?http_request["\']?\s*\(\s*\'((?:[^\']|\'\')*)\'/i', $sql, $found)) {
            foreach ($found[1] as $url) {
                if (($why = Outside::wrong(str_replace("''", "'", $url), $this->project->url())) !== null) {
                    return Reply::json(['message' => $why, 'code' => '22023', 'formattedError' => "ERROR:  22023: {$why}", 'error' => "ERROR:  22023: {$why}"], 400);
                }
            }
        }
        try {
            $engine = $this->project->engine();
            if (! $looks) {
                $done = $engine->script($sql);
            } else {
                // Somebody who may only look gets a transaction that cannot write
                $this->project->db->veiled = true;
                $done = $engine->transaction(fn () => $engine->script($sql), true);
            }
            $rows = $this->rows($done);
            $headers = ['x-socket-schema' => (string) $this->project->catalog()->version];
            if ($done['notes'] !== []) {
                $headers['x-socket-notes'] = rawurlencode(implode("\n", array_slice($done['notes'], 0, 5)));
            }

            return Reply::json($rows, 200, $headers);
        } catch (SqlError|DbError $error) {
            return self::failed($error, $looks);
        }
    }

    /** What the last statement with rows gave @return list<array<string,mixed>> */
    private function rows(array $done, ?int $most = null): array
    {
        foreach (array_reverse($done['results']) as $result) {
            if (($result['rows'] ?? []) !== []) {
                return array_map(fn ($row) => self::show($row, $result['cols'], $this->project->db->mysql), array_slice($result['rows'], 0, $most));
            }
        }

        return [];
    }

    /** @return list<array<string,mixed>> the first rows that a page's query gives, in a transaction that cannot write unless it may */
    public function read(string $sql, bool $write, int $most, int $seconds): array
    {
        $engine = $this->project->engine();
        $db = $this->project->db;
        $name = $db->mysql ? ($db->maria ? 'max_statement_time' : 'max_execution_time') : 'statement_timeout';
        $db->raw($db->mysql ? "set session {$name} = ".($db->maria ? $seconds : $seconds * 1000) : "set {$name} = '{$seconds}s'");
        try {
            if (! $this->who->atLeast(Who::DEVELOPER)) {
                // As in run(). Notebooks are for developers, and if that ever changes, this still holds.
                $write = false;
                $db->veiled = true;
            }

            return $this->rows($write ? $engine->script($sql) : $engine->transaction(fn () => $engine->script($sql), true), $most);
        } finally {
            $db->raw($db->mysql ? "set session {$name} = default" : "reset {$name}");
        }
    }

    public static function failed(SqlError|DbError $error, bool $looks = false): Reply
    {
        $hint = $error->hint ?? ($looks && $error->sqlstate === '42501' ? 'Password hashes, codes and keys are hidden from members who may only look. Name the columns that you need.' : null);
        $text = "ERROR:  {$error->sqlstate}: {$error->getMessage()}".($error->details === null ? '' : "\nDETAIL:  {$error->details}").($hint === null ? '' : "\nHINT:  {$hint}");

        return Reply::json(['message' => $error->getMessage(), 'code' => $error->sqlstate, 'formattedError' => $text, 'error' => $text] + ($error instanceof Unsupported ? ['unavailable' => true] : []), 400);
    }

    /** Values the way the pages know them from Postgres: numbers and JSON as such, times as text with a space */
    public static function show(array $row, array $types, bool $mysql): array
    {
        $shown = [];
        foreach ($row as $name => $value) {
            $type = $types[$name] ?? 'text';
            $kind = Types::kind($type);
            $shown[$name] = match (true) {
                $value === null => null,
                $kind === 'json', $kind === 'array' => is_string($value) ? json_decode($value, false, 512, JSON_BIGINT_AS_STRING) : $value,
                $kind === 'tstz', $kind === 'ts' => is_string($text = Values::toPhp($value, $type)) ? preg_replace(['/T/', '/\+00:00$/'], [' ', '+00'], $text, 1) : $text,
                $kind === 'num' && ! is_float($value) => $mysql ? (string) Values::toText($value, $type) : (string) $value,
                default => Values::toPhp($value, $type),
            };
        }

        return $shown;
    }
}
