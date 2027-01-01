<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Conversations with agents, and the runs they are made of */
final class Sessions implements Keeper
{
    /** A run whose server says nothing for so long has lost its server */
    private const GONE = 90;

    private const COUNTS = ['prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'cached_tokens', 'cache_creation_tokens', 'total_tokens'];

    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    public static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PRESERVE_ZERO_FRACTION | JSON_PARTIAL_OUTPUT_ON_ERROR);
    }

    /** What stands in a column, with {} still an object */
    public static function value(mixed $text, mixed $empty): mixed
    {
        return is_string($text) ? json_decode($text) ?? $empty : $empty;
    }

    public static function check(mixed $id): void
    {
        if ($id !== null && (! is_string($id) || mb_strlen($id) > 255 || str_contains($id, "\0"))) {
            throw new Fail(400, 'bad_request', is_string($id) ? 'session_id must be at most 255 characters' : 'session_id must be a string');
        }
    }

    public static function id(string $prefix): string
    {
        return $prefix.'_'.bin2hex(random_bytes(6));
    }

    // ------------------------------------------------------------------ for a run

    /** The session of this name, or a new one. @return array{0:array,1:bool} */
    public function open(string $agent, ?string $name, ?string $user = null, ?\stdClass $metadata = null): array
    {
        $name = $name === '' ? null : $name;
        $row = $name === null ? null : $this->own->one('ai.agent_sessions', ['session_id' => $name]);
        if ($row !== null) {
            if (Uuid::normal((string) $row['agent_id']) !== Uuid::normal($agent)) {
                throw new Fail(404, 'not_found', 'Session not found');
            }

            return [$row, false];
        }
        $now = Time::now();
        $row = ['id' => Uuid::v4(), 'session_id' => $name ?? self::id('sess'), 'agent_id' => $agent, 'user_id' => $user, 'session_data' => '{}', 'metadata' => $metadata === null ? '{}' : self::json($metadata), 'created_at' => $now, 'updated_at' => $now];
        try {
            $this->project->db->transaction(fn () => $this->own->insert('ai.agent_sessions', $row));
        } catch (DbError $error) {
            // Somebody else began a session of this name just now
            if ($name === null || $error->sqlstate !== '23505') {
                throw $error;
            }

            return $this->open($agent, $name, $user, $metadata);
        }

        return [$row, true];
    }

    /** @param array{workflow?:string,team?:string} $part the run of a workflow or a team that this is a part of */
    public function begin(?array $session, array $agent, string $model, string $message, array $part = []): array
    {
        $now = Time::now();
        $row = ['id' => Uuid::v4(), 'session_id' => $session['id'] ?? null, 'run_id' => self::id(match (key($part)) { 'workflow' => 'wfblk', 'team' => 'delegate', default => 'run' }), 'parent_workflow_execution_id' => $part['workflow'] ?? null, 'parent_orchestration_run_id' => $part['team'] ?? null, 'agent_id' => $agent['id'], 'model' => $model, 'status' => 'running', 'input_messages' => self::json([['role' => 'user', 'content' => $message]]), 'alive_at' => $now, 'started_at' => $now, 'created_at' => $now];
        $this->own->insert('ai.agent_runs', $row);

        return $row;
    }

    /** @return bool false when somebody deleted the run */
    public function alive(array $run): bool
    {
        return $this->project->db->exec($this->project->sql('update {ai.agent_runs} set alive_at = ? where id = ?'), [Time::now(), $run['id']]) > 0;
    }

    public function note(array $run, array $events): void
    {
        $this->own->update('ai.agent_runs', ['id' => $run['id']], ['events' => self::json($events), 'alive_at' => Time::now()]);
    }

    public function called(array $run, string $model, int $step, int $number, string $name, array $arguments, string $said, bool $failed, int $took): void
    {
        if ($this->own->one('ai.agent_runs', ['id' => $run['id']]) === null) {
            throw new Stopped('The session was deleted');
        }
        $this->own->insert('ai.tool_call_events', [
            'id' => Uuid::v4(), 'agent_run_id' => $run['id'], 'agent_id' => $run['agent_id'], 'model' => $model, 'tool_name' => mb_strcut($name, 0, 255), 'status' => $failed ? 'error' : 'success', 'duration_ms' => $took,
            'arguments' => self::json((object) $arguments), 'result' => self::json($said), 'error' => $failed ? mb_strcut($said, 0, 1000) : null, 'step' => $step, 'position' => $number, 'occurred_at' => Time::now(),
        ]);
    }

    public function end(array $run, array $made, array $events): void
    {
        $now = Time::now();
        $calls = $made['calls'];
        $failed = count($this->own->all('ai.tool_call_events', ['agent_run_id' => $run['id'], 'status' => 'error']));
        $output = ['role' => 'assistant', 'content' => $made['content']] + ($made['reasoning'] === [] ? [] : ['reasoning_requested' => true, 'reasoning' => ['summary_text' => implode("\n\n", array_column($made['reasoning'], 'reasoning'))]]);
        $set = [
            'status' => $made['error'] === null ? 'completed' : 'failed', 'model' => $made['model'], 'content' => $made['content'], 'output_messages' => self::json([$output]), 'error' => $made['error'], 'steps' => $made['steps'],
            'events' => self::json($events), 'reasoning_steps' => $made['reasoning'] === [] ? null : self::json($made['reasoning']), 'decision' => null, 'completed_at' => $now, 'alive_at' => $now, 'context_handler_id' => $made['handler'], 'retrieved_context' => $made['context'] === null ? null : self::json($made['context']),
            'tool_call_count' => count($calls), 'tool_call_error_count' => $failed, 'tool_call_duration_ms_total' => array_sum(array_column($calls, 'duration_ms')),
        ];
        foreach (self::COUNTS as $what) {
            $set[$what] = $made['usage'][$what] ?? null;
        }
        $this->own->update('ai.agent_runs', ['id' => $run['id']], $set);
        $run['session_id'] === null || $this->own->update('ai.agent_sessions', ['id' => $run['session_id']], ['updated_at' => $now]);
    }

    public function carry(array $session, Citations $cites): void
    {
        $cites->carry($session['id']);
    }

    public function cited(array $run, Citations $cites, array $cited): void
    {
        $cites->keep($run['id'], $cited);
    }

    /** What was said before, the newest first to stay when there is not room for all of it @return list<array> */
    public function history(array $session, array $run, ?Citations $cites, int $room): array
    {
        $rows = $this->project->db->all($this->project->sql("select id, input_messages, content from {ai.agent_runs} where session_id = ? and status = 'completed' and id <> ? order by created_at desc limit 500"), [$session['id'], $run['id']]);
        $history = [];
        $cited = $rows === [] ? [] : array_flip($this->project->db->column($this->project->sql('select distinct c.run_id from {ai.message_citations} c join {ai.agent_runs} r on r.id = c.run_id where r.session_id = ?'), [$session['id']]));
        foreach ($rows as $row) {
            if (isset($cited[$row['id']])) {
                // Its numbers mean something else in this run
                $row['content'] = $cites?->again($row['id'], (string) $row['content']) ?? Citations::bare((string) $row['content']);
            }
            $pair = [];
            foreach (json_decode($row['input_messages'] ?? '[]', true) ?: [] as $message) {
                if (($message['role'] ?? null) === 'user' && is_string($message['content'] ?? null)) {
                    $pair[] = ['role' => 'user', 'content' => $message['content']];
                }
            }
            $pair[] = ['role' => 'assistant', 'content' => (string) $row['content']];
            $room -= (int) (array_sum(array_map(fn ($one) => strlen($one['content']), $pair)) / 3);
            if ($room < 0) {
                break;
            }
            // An empty answer is not an answer, and some providers refuse it
            if (count($pair) > 1 && trim((string) $row['content']) !== '') {
                array_unshift($history, ...$pair);
            }
        }

        return $history;
    }

    // ------------------------------------------------------------------ a yes or a no from a person

    /**
     * @param  int  $asked  how many questions this run has asked with this one
     * @return string which question this is, so that an answer to the one before is not taken for this one
     */
    public function wait(array $run, int $asked): string
    {
        $question = 'appr_'.bin2hex(random_bytes(12));
        $this->own->update('ai.agent_runs', ['id' => $run['id']], ['decision' => self::json(['waiting' => $question, 'asked' => $asked]), 'alive_at' => Time::now()]);

        return $question;
    }

    /** The question that a run waits with, from its "decision" */
    private static function question(?string $decision): ?string
    {
        $question = json_decode($decision ?? 'null', true)['waiting'] ?? null;

        return is_string($question) ? $question : null;
    }

    public function waited(array $run): void
    {
        $this->own->update('ai.agent_runs', ['id' => $run['id']], ['decision' => null]);
    }

    /** @return ?array{approved:bool,reason?:string} */
    public function decided(array $run): ?array
    {
        $text = $this->project->db->value($this->project->sql('select decision from {ai.agent_runs} where id = ?'), [$run['id']]);
        $said = is_string($text) ? json_decode($text, true) : null;

        return is_bool($said['approved'] ?? null) ? $said : null;
    }

    public function decide(string $id, array $body): Reply
    {
        if (! is_bool($body['approved'] ?? null)) {
            throw new Fail(400, 'bad_request', array_key_exists('approved', $body) ? "'approved' must be a boolean" : "Request body must include 'approved' (boolean)");
        }
        $asked = $body['approval_id'] ?? null;
        if ($asked !== null && ! is_string($asked)) {
            throw new Fail(400, 'bad_request', "'approval_id' must be the one that the approval_requested event named");
        }
        $this->settle();

        return $this->project->db->transaction(function () use ($id, $body, $asked) {
            $row = $this->project->db->one($this->project->sql("select id, decision from {ai.agent_runs} where run_id = ? and status = 'running' for update"), [$id]);
            $question = self::question($row['decision'] ?? null);
            if ($question === null || ($asked !== null && ! hash_equals($question, $asked))) {
                throw new Fail(404, 'not_found', 'Run not found or not waiting for approval');
            }
            if ($asked === null && (json_decode($row['decision'], true)['asked'] ?? 2) !== 1) {
                throw new Fail(400, 'bad_request', "This run has asked more than once, so the answer must name its question: send the 'approval_id' of the approval_requested event");
            }
            $this->own->update('ai.agent_runs', ['id' => $row['id']], ['decision' => self::json(['approved' => $body['approved'], 'reason' => is_string($body['reason'] ?? null) ? mb_strcut($body['reason'], 0, 1000) : ''])]);

            return Reply::json(['status' => 'resumed']);
        });
    }

    /** Runs that a restart or a time limit of the host ended without a word */
    public function settle(): void
    {
        $this->own->update('ai.agent_runs', ['id' => $this->project->db->column($this->project->sql("select id from {ai.agent_runs} where status = 'running' and alive_at < ?"), [Time::in(-self::GONE)])], ['status' => 'failed', 'decision' => null, 'completed_at' => Time::now(), 'error' => 'The server stopped this run before it was done. Your hosting may limit how long a page may take.']);
    }

    // ------------------------------------------------------------------ shown

    private function named(string $id): array
    {
        self::check($id);

        return $this->own->one('ai.agent_sessions', ['session_id' => $id]) ?? throw new Fail(404, 'not_found', 'Session not found');
    }

    public function answer(string $method, string $path, Request $request): ?Reply
    {
        if (! preg_match('#^/([^/]+)(/messages|/runs(?:/([^/]+)/retrieved-context)?)?$#D', $path, $m)) {
            return null;
        }
        $id = rawurldecode($m[1]);
        $below = $m[2] ?? '';
        if ($method === 'DELETE' && $below === '') {
            $this->own->delete('ai.agent_sessions', ['id' => $this->named($id)['id']]);

            return Reply::json(['success' => true, 'message' => 'Session deleted']);
        }
        if ($method !== 'GET') {
            return null;
        }
        self::check($id);
        $session = $this->own->one('ai.agent_sessions', ['session_id' => $id]);
        if ($below === '') {
            $session ?? throw new Fail(404, 'not_found', 'Session not found');

            return Reply::json(['id' => $session['id'], 'session_id' => $session['session_id'], 'agent_id' => $session['agent_id'], 'user_id' => $session['user_id'], 'session_data' => self::value($session['session_data'], new \stdClass), 'metadata' => self::value($session['metadata'], new \stdClass), 'created_at' => Time::json($session['created_at']), 'updated_at' => Time::json($session['updated_at'])]);
        }
        if ($below === '/messages') {
            return Reply::json(['session_id' => $id, 'messages' => $session === null ? [] : $this->messages($session, self::number($request, 'limit', null, 1, 200))]);
        }
        if ($below === '/runs') {
            [$limit, $offset] = [self::number($request, 'limit', 100, 1, 100), self::number($request, 'offset', 0, 0, PHP_INT_MAX)];
            $this->settle();
            $rows = $session === null ? [] : $this->project->db->all($this->project->sql("select * from {ai.agent_runs} where session_id = ? order by created_at, id limit {$limit} offset {$offset}"), [$session['id']]);

            return Reply::json(['session_id' => $id, 'runs' => $this->runs($rows), 'limit' => $limit, 'offset' => $offset]);
        }
        $run = $session === null ? null : $this->own->one('ai.agent_runs', ['session_id' => $session['id'], 'run_id' => rawurldecode($m[3])]);

        return $run === null ? throw new Fail(404, 'not_found', 'Run not found') : Reply::json(['session_id' => $id, 'run_id' => $run['run_id'], 'retrieved_context' => self::value($run['retrieved_context'], [])]);
    }

    public static function number(Request $request, string $name, ?int $usual, int $least, int $most): ?int
    {
        $value = $request->param($name);

        return $value === null || ! preg_match('/^-?\d{1,18}$/D', $value) ? $usual : max($least, min($most, (int) $value));
    }

    private function messages(array $session, ?int $limit): array
    {
        $messages = [];
        $rows = $this->project->db->all($this->project->sql("select * from {ai.agent_runs} where session_id = ? and status = 'completed' order by created_at, id".($limit === null ? '' : " limit {$limit}")), [$session['id']]);
        $cited = Citations::of($this->project, array_column($rows, 'id'));
        foreach ($rows as $row) {
            $about = ['run_id' => $row['run_id'], 'timestamp' => Time::json($row['created_at'])];
            foreach (self::value($row['input_messages'], []) as $message) {
                if (($message->role ?? null) === 'user') {
                    $messages[] = ['role' => 'user', 'content' => $message->content ?? ''] + $about;
                }
            }
            $output = self::value($row['output_messages'], [])[0] ?? new \stdClass;
            $took = $row['started_at'] === null || $row['completed_at'] === null ? null : (int) round(1000 * ((float) (new \DateTimeImmutable($row['completed_at']))->format('U.u') - (float) (new \DateTimeImmutable($row['started_at']))->format('U.u')));
            $messages[] = ['role' => 'assistant', 'content' => $row['content'] ?? ''] + $about + (isset($output->reasoning) ? ['reasoning_requested' => true, 'reasoning_duration_ms' => $took, 'reasoning' => $output->reasoning] : []) + (isset($cited[$row['id']]) ? ['citations' => $cited[$row['id']]] : []);
        }

        return $messages;
    }

    public function run(string $id): Reply
    {
        $this->settle();
        $row = $this->own->one('ai.agent_runs', ['run_id' => $id]) ?? throw new Fail(404, 'not_found', 'Run not found');
        $session = $row['session_id'];

        return Reply::json($this->runs([$row])[0] + ['session_id' => $session, 'retrieved_context' => self::value($row['retrieved_context'], null), 'parent_orchestration_run_id' => $row['parent_orchestration_run_id'], 'parent_workflow_execution_id' => $row['parent_workflow_execution_id'], 'citation_units' => Citations::of($this->project, [$row['id']], true)[$row['id']] ?? []]);
    }

    /** @param list<array> $rows of ai.agent_runs */
    public function runs(array $rows): array
    {
        $calls = [];
        foreach ($rows === [] ? [] : $this->own->all('ai.tool_call_events', ['agent_run_id' => array_column($rows, 'id')], 'step, position') as $call) {
            $calls[$call['agent_run_id']][] = ['step' => (int) $call['step'], 'tool_name' => $call['tool_name'], 'arguments' => self::value($call['arguments'], new \stdClass), 'result' => self::value($call['result'], null), 'duration_ms' => (int) $call['duration_ms']];
        }

        $cited = Citations::of($this->project, array_column($rows, 'id'));

        return array_map(function ($row) use ($calls, $cited) {
            $usage = array_map(intval(...), array_filter(array_intersect_key($row, array_flip(self::COUNTS)), fn ($count) => $count !== null));

            return [
                'id' => $row['id'], 'run_id' => $row['run_id'], 'context_handler_id' => $row['context_handler_id'], 'status' => $row['status'], 'input_messages' => self::value($row['input_messages'], []), 'output_messages' => self::value($row['output_messages'], []),
                'content' => $row['content'], 'usage' => $usage === [] ? null : $usage, 'error' => $row['error'], 'started_at' => Time::json($row['started_at']), 'completed_at' => Time::json($row['completed_at']), 'created_at' => Time::json($row['created_at']),
                'steps' => $row['steps'] === null ? null : (int) $row['steps'], 'events' => self::value($row['events'], []), 'tool_calls' => $calls[$row['id']] ?? [], 'reasoning_steps' => self::value($row['reasoning_steps'], []),
                'agent_id' => $row['agent_id'], 'model' => $row['model'], 'waiting_for_approval' => self::question($row['decision']) !== null, 'approval_id' => self::question($row['decision']),
            ] + (isset($cited[$row['id']]) ? ['citations' => $cited[$row['id']]] : []);
        }, $rows);
    }

    // ------------------------------------------------------------------ those of one agent

    public function ofAgent(string $agent, Request $request): Reply
    {
        $bad = fn (string $message) => throw new Fail(400, 'bad_request', $message);
        [$limit, $offset] = [self::number($request, 'limit', 50, 1, 200), self::number($request, 'offset', 0, 0, PHP_INT_MAX)];
        $text = fn (string $name) => trim($request->param($name) ?? '');
        $where = ['s.agent_id = ?'];
        $params = [$agent];
        if (($search = $text('search')) !== '') {
            $like = '%'.str_replace(['!', '%', '_'], ['!!', '!%', '!_'], mb_strtolower($search)).'%';
            $cast = fn (string $column) => $this->project->db->mysql ? "cast({$column} as char character set utf8mb4)" : "{$column}::text";
            $where[] = "(lower(s.session_id) like ? escape '!' or exists (select 1 from {ai.agent_runs} sr where sr.session_id = s.id and (lower(sr.content) like ? escape '!' or lower({$cast('sr.input_messages')}) like ? escape '!')))";
            array_push($params, $like, $like, $like);
        }
        foreach (['created_after' => '>=', 'created_before' => '<'] as $name => $sign) {
            if ($text($name) !== '') {
                $moment = Time::parse($text($name)) ?? $bad("{$name} must be a date");
                if ($sign === '<') {
                    $moment = (new \DateTimeImmutable(substr($moment, 0, 10)))->modify('+1 day')->format('Y-m-d H:i:s.u');
                }
                $where[] = "s.created_at {$sign} ?";
                $params[] = $moment;
            }
        }
        $having = [];
        foreach (['min_runs' => '>=', 'max_runs' => '<='] as $name => $sign) {
            if ($text($name) !== '') {
                preg_match('/^\d{1,9}$/D', $text($name)) || $bad("{$name} must be an integer, got '{$text($name)}'");
                $having[] = "count(r.id) {$sign} {$text($name)}";
            }
        }
        $sql = $this->project->sql('select s.id, count(r.id) as run_count, max(r.created_at) as last_activity_at from {ai.agent_sessions} s left join {ai.agent_runs} r on r.session_id = s.id where '.implode(' and ', $where).' group by s.id'.($having === [] ? '' : ' having '.implode(' and ', $having)));
        $total = (int) $this->project->db->value("select count(*) from ({$sql}) as f", $params);
        $rows = $this->project->db->all("select * from ({$sql}) as f order by case when last_activity_at is null then 1 else 0 end, last_activity_at desc, id limit {$limit} offset {$offset}", $params);
        $about = $rows === [] ? [] : array_column($this->own->all('ai.agent_sessions', ['id' => array_column($rows, 'id')]), null, 'id');
        $first = [];
        foreach ($rows === [] ? [] : array_chunk(array_column($rows, 'id'), 50) as $some) {
            foreach ($this->project->db->all($this->project->sql('select r.session_id, r.input_messages from {ai.agent_runs} r where r.session_id in ('.implode(', ', array_fill(0, count($some), '?')).') and r.created_at = (select min(f.created_at) from {ai.agent_runs} f where f.session_id = r.session_id)'), $some) as $row) {
                $said = json_decode($row['input_messages'] ?? '[]', true)[0]['content'] ?? null;
                $first[$row['session_id']] ??= is_string($said) ? mb_substr($said, 0, 100) : null;
            }
        }

        return Reply::json(['sessions' => array_map(fn ($row) => [
            'session_id' => $about[$row['id']]['session_id'], 'run_count' => (int) $row['run_count'], 'last_activity_at' => Time::json($row['last_activity_at']), 'created_at' => Time::json($about[$row['id']]['created_at']),
            'first_message' => $first[$row['id']] ?? null, 'metadata' => self::value($about[$row['id']]['metadata'], new \stdClass),
        ], $rows), 'total' => $total, 'limit' => $limit, 'offset' => $offset]);
    }

    /** What an app writes on a session of its own */
    public static function metadata(mixed $given): ?\stdClass
    {
        $bad = fn (string $message) => throw new Fail(400, 'bad_request', $message);
        $given === null || $given instanceof \stdClass || $bad('metadata must be a JSON object');
        $given === null || strlen(self::json($given)) <= 16_384 || $bad('metadata is limited to 16384 bytes of JSON');
        $given === null || ! str_contains(self::json($given), '\u0000') || $bad('metadata must be JSON without NUL characters');

        return $given;
    }

    /** A session that may start with a conversation from elsewhere */
    public function create(array $agent, array $body, array $raw): Reply
    {
        $bad = fn (string $message) => throw new Fail(400, 'bad_request', $message);
        $given = $body['initial_messages'] ?? [];
        is_array($given) && array_is_list($given) || $bad('initial_messages must be a list');
        count($given) <= 200 || $bad('initial_messages is limited to 200 messages; got '.count($given));
        count($given) % 2 === 0 || $bad('initial_messages must contain an even number of messages (user/assistant pairs); got '.count($given));
        foreach ($given as $at => $message) {
            $role = $at % 2 === 0 ? 'user' : 'assistant';
            is_array($message) || $bad("initial_messages[{$at}] must be an object");
            ($message['role'] ?? null) === $role || $bad("initial_messages[{$at}] must have role '{$role}' — initial_messages must alternate user/assistant, starting with user");
            is_string($message['content'] ?? null) || $bad("initial_messages[{$at}] content must be a string");
            trim($message['content']) !== '' || $bad("initial_messages[{$at}] content must not be empty");
            mb_strlen($message['content']) <= 20_000 || $bad("initial_messages[{$at}] content is limited to 20000 characters; got ".mb_strlen($message['content']));
        }
        $metadata = self::metadata($raw['metadata'] ?? null);
        $user = $body['user_id'] ?? null;
        $user !== null || $given === [] || $bad('user_id is required to seed initial_messages as service role');
        $user === null || ($user = Uuid::normal(is_string($user) ? $user : '')) !== null || $bad('user_id must be a uuid');

        return $this->project->db->transaction(function () use ($agent, $given, $metadata, $user) {
            [$session] = $this->open($agent['id'], null, $user, $metadata);
            $now = microtime(true);
            foreach (array_chunk($given, 2) as $at => [$asked, $answered]) {
                // Their order is that of their times
                $time = \DateTimeImmutable::createFromFormat('U.u', sprintf('%.6F', $now + $at / 1_000_000))->format('Y-m-d H:i:s.u');
                $this->own->insert('ai.agent_runs', ['id' => Uuid::v4(), 'session_id' => $session['id'], 'run_id' => self::id('seed'), 'agent_id' => $agent['id'], 'model' => $agent['model'], 'status' => 'completed', 'content' => $answered['content'],
                    'input_messages' => self::json([['role' => 'user', 'content' => $asked['content']]]), 'output_messages' => self::json([['role' => 'assistant', 'content' => $answered['content']]]), 'started_at' => $time, 'completed_at' => $time, 'created_at' => $time]);
            }

            return Reply::json(['session_id' => $session['session_id']], 201);
        });
    }
}
