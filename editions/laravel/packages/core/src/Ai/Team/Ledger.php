<?php

namespace Socket\Core\Ai\Team;

use Socket\Core\Ai\Citations;
use Socket\Core\Ai\Keeper;
use Socket\Core\Ai\Sessions;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Conversations with teams, and their runs */
final class Ledger implements Keeper
{
    /** A run whose server says nothing for so long has lost its server */
    private const GONE = 90;

    /** What an answer cited, among its events */
    public const CITED = 'citations';

    private const COUNTS = ['prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'cached_tokens', 'cache_creation_tokens', 'total_tokens'];

    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    /** The session of this name, or a new one. @return array{0:array,1:bool} */
    public function open(string $team, ?string $name, ?string $user = null, ?\stdClass $metadata = null): array
    {
        $name = $name === '' ? null : $name;
        $row = $name === null ? null : $this->own->one('ai.orchestration_sessions', ['session_id' => $name]);
        if ($row !== null) {
            // A conversation belongs to one team, also for whoever knows its name
            if (Uuid::normal((string) $row['orchestration_id']) !== Uuid::normal($team)) {
                throw new Fail(404, 'not_found', 'Session not found');
            }

            return [$row, false];
        }
        $now = Time::now();
        $row = ['id' => Uuid::v4(), 'session_id' => $name ?? Sessions::id('orch_sess'), 'orchestration_id' => $team, 'user_id' => $user, 'metadata' => $metadata === null ? '{}' : Sessions::json($metadata), 'created_at' => $now, 'updated_at' => $now];
        try {
            $this->project->db->transaction(fn () => $this->own->insert('ai.orchestration_sessions', $row));
        } catch (DbError $error) {
            if ($name === null || $error->sqlstate !== '23505') {
                throw $error;
            }

            return $this->open($team, $name, $user, $metadata);
        }

        return [$row, true];
    }

    public function begin(array $session, array $team, string $model, string $message, bool $thinks): array
    {
        $now = Time::now();
        $row = ['id' => Uuid::v4(), 'session_id' => $session['id'], 'run_id' => Sessions::id('orch_run'), 'orchestration_id' => $team['id'], 'model' => $model, 'status' => 'running', 'input_messages' => Sessions::json([['role' => 'user', 'content' => $message]]),
            'reasoning_requested' => $this->project->db->mysql ? (int) $thinks : ($thinks ? 'true' : 'false'), 'alive_at' => $now, 'started_at' => $now, 'created_at' => $now];
        $this->own->insert('ai.orchestration_runs', $row);

        return $row;
    }

    public function alive(array $run): bool
    {
        return $this->project->db->exec($this->project->sql('update {ai.orchestration_runs} set alive_at = ? where id = ?'), [Time::now(), $run['id']]) > 0;
    }

    public function note(array $run, array $events): void
    {
        $this->own->update('ai.orchestration_runs', ['id' => $run['id']], ['events' => Sessions::json($events), 'alive_at' => Time::now()]);
    }

    public function called(array $run, string $model, int $step, int $number, string $name, array $arguments, string $said, bool $failed, int $took): void
    {
        // The events hold the calls of a supervisor. Those of its members are written down with their own runs.
    }

    public function end(array $run, array $made, array $events): void
    {
        $now = Time::now();
        $set = ['status' => $made['error'] === null ? 'completed' : 'failed', 'model' => $made['model'], 'content' => $made['content'], 'error' => $made['error'], 'steps' => $made['steps'], 'events' => Sessions::json($events), 'completed_at' => $now, 'alive_at' => $now];
        foreach (self::COUNTS as $what) {
            $set[$what] = $made['usage'][$what] ?? null;
        }
        $this->own->update('ai.orchestration_runs', ['id' => $run['id']], $set);
        $this->own->update('ai.orchestration_sessions', ['id' => $run['session_id']], ['updated_at' => $now]);
    }

    /** @return array{0:list<array>,1:list<array>} the events without the note of what was cited, and that */
    public static function apart(?string $events): array
    {
        $cited = $left = [];
        foreach (json_decode($events ?? '[]', true) ?: [] as $event) {
            ($event['type'] ?? null) === self::CITED ? $cited = $event['citations'] ?? [] : $left[] = $event;
        }

        return [$left, $cited];
    }

    public function history(array $session, array $run, ?Citations $cites, int $room): array
    {
        $rows = $this->project->db->all($this->project->sql("select id, input_messages, content, events from {ai.orchestration_runs} where session_id = ? and status = 'completed' and id <> ? order by created_at desc limit 200"), [$session['id'], $run['id']]);
        $history = [];
        foreach ($rows as $row) {
            $content = (string) $row['content'];
            if (self::apart($row['events'])[1] !== []) {
                // Its numbers mean something else in this run
                $content = $cites?->again($row['id'], $content) ?? Citations::bare($content);
            }
            $asked = json_decode($row['input_messages'] ?? '[]', true)[0]['content'] ?? null;
            $room -= (int) ((strlen((string) $asked) + strlen($content)) / 3);
            if ($room < 0) {
                break;
            }
            if (is_string($asked) && trim($content) !== '') {
                array_unshift($history, ['role' => 'user', 'content' => $asked], ['role' => 'assistant', 'content' => $content]);
            }
        }

        return $history;
    }

    public function carry(array $session, Citations $cites): void
    {
        $all = [];
        foreach ($this->project->db->all($this->project->sql("select id, events from {ai.orchestration_runs} where session_id = ? and status = 'completed' order by created_at desc limit 10"), [$session['id']]) as $row) {
            [, $cited] = self::apart($row['events']);
            $cited === [] || $all[$row['id']] = $cited;
        }
        $cites->take($all);
    }

    public function cited(array $run, Citations $cites, array $cited): void
    {
        if ($cited === []) {
            return;
        }
        $row = $this->own->one('ai.orchestration_runs', ['id' => $run['id']]);
        [$events] = self::apart($row['events'] ?? '[]');
        $this->own->update('ai.orchestration_runs', ['id' => $run['id']], ['events' => Sessions::json([...$events, ['type' => self::CITED, 'citations' => $cited]])]);
    }

    /** Only a member of a team can be asked for a yes, so nobody waits here */
    public function wait(array $run, int $asked): string
    {
        return '';
    }

    public function waited(array $run): void {}

    public function decided(array $run): ?array
    {
        return ['approved' => false, 'reason' => 'The supervisor of a team cannot ask anybody'];
    }

    /** Runs that a restart or a time limit of the host ended without a word */
    public function settle(): void
    {
        $gone = $this->project->db->column($this->project->sql("select id from {ai.orchestration_runs} where status = 'running' and alive_at < ?"), [Time::in(-self::GONE)]);
        $gone === [] || $this->own->update('ai.orchestration_runs', ['id' => $gone], ['status' => 'failed', 'completed_at' => Time::now(), 'error' => 'The server stopped this run before it was done. Your hosting may limit how long a page may take.']);
    }
}
