<?php

namespace Socket\Core\Ai;

use Socket\Core\Access;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * The AI service, at /api. It takes the service key and nothing else, so it is for an app's own server
 * and for the dashboard, and a browser cannot call it.
 */
final class Api
{
    /** What the addresses below /api begin with */
    public const AREAS = ['agents', 'ai-provider-keys', 'config', 'context-handlers', 'copilot', 'database', 'internal', 'knowledge-bases', 'observability', 'orchestrations', 'project-copilot', 'sessions', 'settings', 'sources', 'tools', 'webhooks', 'workflows'];

    /** Of these, what this edition does not have yet */
    private const LATER = ['internal', 'project-copilot'];

    private Settings $settings;

    private Own $own;

    public function __construct(private Project $project)
    {
        $this->settings = new Settings($project);
        $this->own = new Own($project);
    }

    /** @param bool $known the dashboard has checked already who asks, and what they may do */
    public function handle(Request $request, bool $known = false): Reply
    {
        try {
            // A webhook is called by strangers, who show its own secret
            $hook = preg_match('#^/webhooks/([^/]+)/?$#D', $request->path, $m) === 1;
            $known || $hook || (new Access($this->project))->service($request);
            $reply = ($hook ? $this->webhook($m[1], $request) : $this->route($request)) ?? throw new Fail(404, 'not_found', 'There is nothing at this address');
        } catch (Refused $refused) {
            $reply = Reply::json($refused->body, $refused->status);
        } catch (Fail $fail) {
            $reply = Reply::json(['error' => $fail->getMessage(), 'code' => $fail->errorCode], $fail->status, $fail->headers);
        } catch (SqlError|DbError $error) {
            $this->project->host?->log('ai', 'error', $error->getMessage(), ['code' => $error->sqlstate, 'path' => $request->path]);
            $reply = Reply::json(['error' => 'The database refused this. The project\'s logs say why.'], 500);
        }
        // What stands here is for one server, and holds what people said
        $reply->headers += ['cache-control' => 'no-store'];

        return $reply;
    }

    private function webhook(string $id, Request $request): ?Reply
    {
        return $request->method === 'POST' ? (new Flow\Flows($this->project, $this->settings))->webhook($id, $request) : throw new Fail(405, 'method_not_allowed', 'Send this as a POST');
    }

    private function route(Request $request): ?Reply
    {
        $method = $request->method === 'HEAD' ? 'GET' : $request->method;
        if (! preg_match('#^/([a-z-]+)(/.*)?$#D', rtrim($request->path, '/'), $m)) {
            return null;
        }
        [$area, $path] = [$m[1], $m[2] ?? ''];
        if (in_array($area, self::LATER, true)) {
            throw new Fail(404, 'not_here', 'This edition does not have this service yet');
        }
        $raw = $body = [];
        if ("{$method} {$area}{$path}" === 'POST sources/upload') {
            return (new Knowledge\Sources($this->project, $this->settings))->answer($method, $path, [], [], $request);
        }
        if (in_array($method, ['POST', 'PUT', 'PATCH'], true)) {
            $sent = $request->json();
            if ($sent !== null && ! $sent instanceof \stdClass) {
                throw new Fail(400, 'bad_request', 'Request body must be a JSON object');
            }
            $raw = $request->fields();
            $body = json_decode($request->body() === '' ? '{}' : $request->body(), true, 512, JSON_BIGINT_AS_STRING) ?? [];
        }

        return match ($area) {
            'agents' => $this->agents($method, $path, $body, $raw, $request),
            'workflows' => (new Flow\Flows($this->project, $this->settings))->answer($method, $path, $body, $raw, $request),
            'copilot' => (new Copilot($this->project, $this->settings))->answer($method, $path, $body, $request),
            'orchestrations' => (new Team\Teams($this->project, $this->settings))->answer($method, $path, $body, $raw, $request),
            'sessions' => (new Sessions($this->project))->answer($method, $path, $request),
            'settings' => $this->settings->answer($method, $path, $body),
            'ai-provider-keys' => (new Keys($this->project))->answer($method, $path, $body),
            'tools' => $this->tools($method, $path, $body, $raw),
            'sources' => (new Knowledge\Sources($this->project, $this->settings))->answer($method, $path, $body, $raw, $request),
            'knowledge-bases' => (new Knowledge\Bases($this->project, $this->settings))->answer($method, $path, $body, $raw, $request),
            'context-handlers' => (new Knowledge\Context($this->project, $this->settings, new Keys($this->project)))->answer($method, $path, $body, $request),
            'config' => $method === 'GET' && $path === '/kb-defaults' ? Reply::json(Knowledge\Bases::defaults($this->settings)) : null,
            'database' => $method === 'GET' && $path === '/tables' ? $this->tables($request->param('schema') ?: 'public') : null,
            'observability' => $method === 'GET' ? $this->numbers($path, $request) : null,
            default => null,
        };
    }

    private function agents(string $method, string $path, array $body, array $raw, Request $request): ?Reply
    {
        $agents = new Agents($this->project, $this->settings);
        $sessions = new Sessions($this->project);
        if (preg_match('#^/runs/([^/]+)(/approve)?$#D', $path, $m)) {
            return match (true) {
                isset($m[2]) && $method === 'POST' => $sessions->decide(rawurldecode($m[1]), $body),
                ! isset($m[2]) && $method === 'GET' => $sessions->run(rawurldecode($m[1])),
                default => null,
            };
        }
        if (preg_match('#^/([^/]+)/run(/stream)?$#D', $path, $m)) {
            return $method === 'POST' ? $this->run($agents->find($m[1]), $body, isset($m[2])) : null;
        }
        if (preg_match('#^/([^/]+)/sessions(?:/([^/]+))?$#D', $path, $m)) {
            $agent = $agents->find($m[1]);
            if (! isset($m[2])) {
                return match ($method) {
                    'GET' => $sessions->ofAgent($agent['id'], $request),
                    'POST' => $sessions->create($agent, $body, $raw),
                    default => null,
                };
            }
            $id = rawurldecode($m[2]);
            Sessions::check($id);
            if ($method !== 'DELETE') {
                return null;
            }
            if ($this->own->one('ai.agent_sessions', ['session_id' => $id, 'agent_id' => $agent['id']]) === null) {
                throw new Fail(404, 'not_found', 'Session not found');
            }
            $this->own->delete('ai.agent_sessions', ['session_id' => $id]);

            return Reply::none();
        }

        return $agents->answer($method, $path, $body, $raw, $request);
    }

    private function run(array $agent, array $body, bool $stream): Reply
    {
        $runner = new Runner($this->project, $this->settings, new Keys($this->project));
        $job = $runner->prepare($agent, $body, $stream);
        // The model may take minutes, and whoever asked may go away meanwhile. What was begun is finished.
        self::patient();
        if (! $stream) {
            $done = $runner->run($job);
            if ($done['status'] === 'failed') {
                return Reply::json(['error' => "Agent run failed: {$done['error']}"] + $done, 500);
            }

            return Reply::json($done);
        }

        return self::streamed(fn (\Closure $say) => $runner->run($job, $say));
    }

    /** @param \Closure(\Closure(?array):void):mixed $run */
    public static function streamed(\Closure $run): Reply
    {
        self::patient();

        return new Reply(200, function () use ($run) {
            self::patient();
            while (ob_get_level() > 0 && @ob_end_flush());
            $say = function (?array $event) {
                echo $event === null ? ": keepalive\n\n" : 'data: '.Sessions::json($event)."\n\n";
                @flush();
            };
            $run($say);
        }, ['content-type' => 'text/event-stream; charset=utf-8', 'cache-control' => 'no-cache, no-transform', 'x-accel-buffering' => 'no']);
    }

    private static function patient(): void
    {
        ignore_user_abort(true);
        function_exists('set_time_limit') && @set_time_limit(0);
        @ini_set('zlib.output_compression', '0');
    }

    // ------------------------------------------------------------------ tools of the owner's own

    private function tools(string $method, string $path, array $body, array $raw): ?Reply
    {
        $shown = fn (array $row) => ['id' => $row['id'], 'name' => $row['name'], 'description' => $row['description'], 'type' => $row['type'], 'input_schema' => Sessions::value($row['input_schema'], new \stdClass), 'config' => Sealed::shown('tool', Sessions::value($row['config'], new \stdClass)), 'created_at' => Time::json($row['created_at'])];
        if ($path === '' && $method === 'GET') {
            return Reply::json(['tools' => [
                ...array_map(fn ($tool) => ['id' => null, 'name' => $tool['name'], 'description' => $tool['description'], 'type' => 'builtin', 'input_schema' => $tool['input_schema'], 'config' => new \stdClass], array_values(Tools::own())),
                ...array_map($shown, $this->own->all('ai.tools', [], 'created_at, id')),
            ]]);
        }
        $bad = fn (string $message, int $status = 400) => throw new Fail($status, $status === 404 ? 'not_found' : 'bad_request', $message);
        $id = preg_match('#^/([^/]+)$#D', $path, $m) ? Uuid::normal($m[1]) : null;
        $row = $id === null ? null : $this->own->one('ai.tools', ['id' => $id]);
        if ($path === '' && $method === 'POST') {
            array_filter(['name', 'description', 'type', 'input_schema'], fn ($field) => empty($body[$field])) === [] || $bad('name, description, type, and input_schema are required');
        } elseif ($path === '') {
            return null;
        } elseif ($row === null) {
            $bad('Tool not found', 404);
        } elseif ($method === 'GET') {
            return Reply::json($shown($row));
        } elseif ($method === 'DELETE') {
            $this->own->delete('ai.tools', ['id' => $id]);

            return Reply::json(['deleted' => true]);
        } elseif (! in_array($method, ['PUT', 'PATCH'], true)) {
            return null;
        }
        $set = [];
        foreach (['name' => 255, 'description' => 20_000] + ($row === null ? ['type' => 50] : []) as $field => $most) {
            if (array_key_exists($field, $body)) {
                is_string($body[$field]) && trim($body[$field]) !== '' && mb_strlen($body[$field]) <= $most || $bad("{$field} must be text of at most {$most} characters");
                $set[$field] = $body[$field];
            }
        }
        if (isset($set['name'])) {
            isset(Tools::own()[$set['name']]) && $bad("{$set['name']} is the name of a built-in tool");
        }
        foreach (['input_schema', 'config'] as $field) {
            if (array_key_exists($field, $body)) {
                $raw[$field] instanceof \stdClass || $bad("{$field} must be an object");
                $set[$field] = Sessions::json($raw[$field]);
                strlen($set[$field]) <= 200_000 || $bad("{$field} is too large");
            }
        }
        if (isset($set['config']) || $row === null) {
            $end = $body['config']['endpoint'] ?? null;
            $before = json_decode($row['config'] ?? '{}', true)['endpoint'] ?? null;
            $end === null || $end === '' || (is_string($end) && preg_match('#^https?://[^\s/]+\S*$#iD', $end)) || $bad('config.endpoint must be an http or https address');
            // A host with an argument of the tool in it is known only when the tool is called
            if (is_string($end) && $end !== '' && $end !== $before && ! str_contains((string) preg_replace('#^https?://([^/?\#]*).*$#is', '$1', $end), '{')) {
                ($why = Outside::wrong((string) preg_replace('/\{[\w-]+\}/', 'x', $end), $this->project->url())) === null || $bad("config.endpoint: {$why}");
            }
        }
        $now = Time::now();
        $id ??= Uuid::v4();
        if (isset($set['config'])) {
            $set['config'] = (new Sealed($this->project))->close('tool', $id, $set['config'], $row['config'] ?? null);
        }
        if ($row === null) {
            $this->own->insert('ai.tools', ['id' => $id] + $set + ['config' => '{}', 'created_at' => $now, 'updated_at' => $now]);
        } elseif ($set !== []) {
            $this->own->update('ai.tools', ['id' => $id], $set + ['updated_at' => $now]);
            // The agents know their tools by name
            isset($set['name']) && $this->own->update('ai.agent_tools', ['tool_id' => $id], ['tool_name' => $set['name']]);
        }

        return Reply::json($shown($this->own->one('ai.tools', ['id' => $id])), $row === null ? 201 : 200);
    }

    private function tables(string $schema): Reply
    {
        if (Database::closed($schema)) {
            throw new Fail(400, 'bad_request', "Schema '{$schema}' is not available here");
        }
        $names = array_column(array_filter($this->project->catalog()->of($schema), fn ($table) => ($table['kind'] ?? 'table') === 'table'), 'name');
        sort($names);

        return Reply::json(['tables' => $names]);
    }

    // ------------------------------------------------------------------ what the pages about usage count

    private function numbers(string $path, Request $request): ?Reply
    {
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        (new Sessions($this->project))->settle();
        $since = function (string $column) use ($request): array {
            $from = Time::parse($request->param('since') ?? '') ?? throw new Fail(400, 'bad_request', 'since is required');
            $where = ["{$column} >= ?"];
            $params = [$from];
            if (($to = $request->param('until')) !== null && $to !== '') {
                $where[] = "{$column} < ?";
                $params[] = Time::parse($to) ?? throw new Fail(400, 'bad_request', 'until must be a date');
            }
            foreach (['models' => 'model', 'agent_ids' => 'agent_id'] as $name => $field) {
                $some = array_values(array_filter(array_map(trim(...), explode(',', $request->param($name) ?? '')), fn ($one) => $one !== '' && ($field === 'model' || Uuid::normal($one) !== null)));
                if ($some !== []) {
                    $where[] = "{$field} in (".implode(', ', array_fill(0, count($some), '?')).')';
                    array_push($params, ...$some);
                }
            }

            return [implode(' and ', $where), $params];
        };
        $whole = fn (mixed $count) => $count === null ? null : (int) $count;
        switch ($path) {
            case '/health':
                return Reply::json([
                    'activeRuns' => (int) $db->value($sql("select count(*) from {ai.agent_runs} where status = 'running'")),
                    'failedRuns24h' => (int) $db->value($sql("select count(*) from {ai.agent_runs} where status = 'failed' and created_at >= ?"), [Time::in(-86_400)]),
                    'stuckExtractions' => (int) $db->value($sql("select count(*) from {ai.sources} where extraction_status in ('pending', 'extracting') and updated_at < ?"), [Time::in(-3600)]),
                    'failedIndexedSources' => (int) $db->value($sql("select count(*) from {ai.indexed_sources} where index_status = 'failed'")), 'runningWorkflows' => (int) $db->value($sql("select count(*) from {ai.workflow_executions} where status = 'running' and started_at < ?"), [Time::in(-600)]),
                ]);
            case '/agent-runs':
                [$where, $params] = $since('created_at');
                $limit = Sessions::number($request, 'limit', 5000, 1, 20_000);
                $rows = $db->all($sql("select id, status, created_at, started_at, completed_at, error, model, agent_id, prompt_tokens, completion_tokens, reasoning_tokens, total_tokens from {ai.agent_runs} where {$where} order by created_at desc limit {$limit}"), $params);

                return Reply::json(['runs' => array_map(fn ($row) => ['created_at' => Time::json($row['created_at']), 'started_at' => Time::json($row['started_at']), 'completed_at' => Time::json($row['completed_at']), 'prompt_tokens' => $whole($row['prompt_tokens']), 'completion_tokens' => $whole($row['completion_tokens']), 'reasoning_tokens' => $whole($row['reasoning_tokens']), 'total_tokens' => $whole($row['total_tokens'])] + $row, $rows), 'truncated' => count($rows) === $limit]);
            case '/tool-calls':
                [$where, $params] = $since('occurred_at');
                $limit = Sessions::number($request, 'limit', 20_000, 1, 20_000);
                $rows = $db->all($sql("select tool_name, status, duration_ms, agent_id, model, occurred_at from {ai.tool_call_events} where {$where} order by occurred_at desc limit {$limit}"), $params);

                return Reply::json(['events' => array_map(fn ($row) => ['duration_ms' => $whole($row['duration_ms']), 'occurred_at' => Time::json($row['occurred_at'])] + $row, $rows), 'truncated' => count($rows) === $limit]);
            case '/filter-options':
                return Reply::json(['models' => $db->column($sql('select distinct model from {ai.agent_runs} where model is not null order by model limit 10000')), 'agents' => $db->all($sql('select id, name from {ai.agents} order by name limit 500'))]);
            case '/agents-lookup':
                $ids = array_values(array_filter(array_map(Uuid::normal(...), explode(',', $request->param('ids') ?? ''))));

                return Reply::json(['agents' => $ids === [] ? [] : $db->all($sql('select id, name from {ai.agents} where id in ('.implode(', ', array_fill(0, count($ids), '?')).')'), $ids)]);
            case '/workflow-runs':
                [$where, $params] = $since('created_at');
                $limit = Sessions::number($request, 'limit', 5000, 1, 20_000);
                $rows = $db->all($sql("select id, status, created_at, started_at, completed_at, error, workflow_id from {ai.workflow_executions} where {$where} order by created_at desc limit {$limit}"), $params);

                return Reply::json(['runs' => array_map(fn ($row) => ['created_at' => Time::json($row['created_at']), 'started_at' => Time::json($row['started_at']), 'completed_at' => Time::json($row['completed_at'])] + $row, $rows), 'truncated' => count($rows) === $limit]);
            case '/orchestration-runs':
                [$where, $params] = $since('created_at');
                $limit = Sessions::number($request, 'limit', 50_000, 1, 50_000);
                $rows = $db->all($sql("select id, created_at, status, model, prompt_tokens, completion_tokens, reasoning_tokens, total_tokens from {ai.orchestration_runs} where {$where} order by created_at desc limit {$limit}"), $params);

                return Reply::json(['runs' => array_map(fn ($row) => ['created_at' => Time::json($row['created_at']), 'prompt_tokens' => $whole($row['prompt_tokens']), 'completion_tokens' => $whole($row['completion_tokens']), 'reasoning_tokens' => $whole($row['reasoning_tokens']), 'total_tokens' => $whole($row['total_tokens'])] + $row, $rows), 'truncated' => count($rows) === $limit]);
            case '/workflow-block-logs':
                [$where, $params] = $since('created_at');
                $limit = Sessions::number($request, 'limit', 50_000, 1, 50_000);
                $rows = $db->all($sql("select id, created_at, status, block_type, model, prompt_tokens, completion_tokens, reasoning_tokens, total_tokens from {ai.workflow_block_logs} where block_type = 'agent' and {$where} order by created_at desc limit {$limit}"), $params);

                return Reply::json(['logs' => array_map(fn ($row) => ['created_at' => Time::json($row['created_at']), 'prompt_tokens' => $whole($row['prompt_tokens']), 'completion_tokens' => $whole($row['completion_tokens']), 'reasoning_tokens' => $whole($row['reasoning_tokens']), 'total_tokens' => $whole($row['total_tokens'])] + $row, $rows), 'truncated' => count($rows) === $limit]);
            case '/extraction-status':
                return Reply::json(['sources' => [], 'indexed_sources' => []]);
        }

        return null;
    }
}
