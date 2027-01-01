<?php

namespace Socket\Core\Ai\Team;

use Socket\Core\Ai\Agents;
use Socket\Core\Ai\Api;
use Socket\Core\Ai\Given;
use Socket\Core\Ai\Keys;
use Socket\Core\Ai\Knowledge\Lists;
use Socket\Core\Ai\Sessions;
use Socket\Core\Ai\Settings;
use Socket\Core\Ai\Tools;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Teams of agents, which the addresses call orchestrations: their members, hooks, sessions and runs */
final class Teams
{
    private const STRATEGIES = ['parallel', 'sequential', 'supervisor'];

    /** These go by the tables that were chosen for one agent */
    private const ONLY_AGENTS = ['database_query', 'database_write'];

    private const MOST = 50;

    private Own $own;

    private Ledger $ledger;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
        $this->ledger = new Ledger($project);
    }

    private static function bad(string $message, int $status = 400): never
    {
        throw new Fail($status, $status === 409 ? 'conflict' : ($status === 404 ? 'not_found' : 'bad_request'), $message);
    }

    public function answer(string $method, string $path, array $body, array $raw, Request $request): ?Reply
    {
        if ($path === '') {
            return match ($method) {
                'GET' => $this->list($request),
                'POST' => $this->create($body, $raw),
                default => null,
            };
        }
        if (preg_match('#^/runs/([^/]+)$#D', $path, $m)) {
            return $method === 'GET' ? $this->run(rawurldecode($m[1])) : null;
        }
        if (! preg_match('#^/([^/]+)(?:/(run/stream|entities|hooks|sessions)(?:/([^/]+)(/messages)?)?)?$#D', $path, $m)) {
            return null;
        }
        $id = Uuid::normal($m[1]);
        $team = ($id === null ? null : $this->own->one('ai.orchestrations', ['id' => $id])) ?? self::bad('Orchestration not found', 404);
        $below = isset($m[3]) ? rawurldecode($m[3]) : null;

        return match ($m[2] ?? '') {
            '' => match ($method) {
                'GET' => Reply::json(self::shown($team) + ['entities' => $this->members($team['id'])]),
                'PUT' => $this->change($team, $body, $raw),
                'DELETE' => $this->own->delete('ai.orchestrations', ['id' => $team['id']]) >= 0 ? Reply::json(['deleted' => true]) : null,
                default => null,
            },
            'entities' => isset($m[4]) ? null : $this->entities($method, $team, $below, $body, $raw),
            'hooks' => isset($m[4]) ? null : $this->hooks($method, $team, $below, $body, $raw),
            'sessions' => $this->sessions($method, $team, $below, isset($m[4]), $body, $raw),
            'run/stream' => $method === 'POST' && $below === null ? $this->start($team, $body) : null,
        };
    }

    // ------------------------------------------------------------------ teams

    private static function shown(array $row): array
    {
        return [
            'id' => $row['id'], 'name' => $row['name'], 'description' => $row['description'], 'strategy' => $row['strategy'], 'orchestrator_config' => Sessions::value($row['orchestrator_config'], new \stdClass),
            'settings' => Sessions::value($row['settings'], new \stdClass), 'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at']),
        ];
    }

    private function list(Request $request): Reply
    {
        $asked = Lists::asked($request, ['created_at', 'last_run_at', 'name', 'updated_at']);
        $paged = $request->param('limit') !== null || $request->param('offset') !== null;
        $where = $asked['like'] === null ? '' : "where lower(o.name) like ? escape '!'";
        $params = $asked['like'] === null ? [] : [$asked['like']];
        $order = str_starts_with($asked['order'], 'last_run_at') ? "case when last_run_at is null then 1 else 0 end, {$asked['order']}" : "o.{$asked['order']}";
        $sql = $this->project->sql(...);
        $rows = $this->project->db->all($sql("select * from (select o.*, (select count(*) from {ai.orchestration_entities} e where e.orchestration_id = o.id) as entity_count, (select count(*) from {ai.orchestration_sessions} s where s.orchestration_id = o.id) as session_count, (select max(r.created_at) from {ai.orchestration_runs} r where r.orchestration_id = o.id) as last_run_at from {ai.orchestrations} o {$where}) o order by {$order}, o.id".($paged ? " limit {$asked['limit']} offset {$asked['offset']}" : ' limit 10000')), $params);

        return Reply::json(['orchestrations' => array_map(fn ($row) => array_diff_key(self::shown($row), ['orchestrator_config' => 1]) + ['entity_count' => (int) $row['entity_count'], 'session_count' => (int) $row['session_count'], 'last_run_at' => Time::json($row['last_run_at'])], $rows)]
            + ($paged ? ['total' => (int) $this->project->db->value($sql("select count(*) from {ai.orchestrations} o {$where}"), $params), 'limit' => $asked['limit'], 'offset' => $asked['offset']] : []));
    }

    private static function object(array $raw, string $name): string
    {
        $value = $raw[$name] ?? null;
        $value === null || $value instanceof \stdClass || self::bad("{$name} must be an object");
        $text = Sessions::json($value ?? new \stdClass);
        strlen($text) <= 200_000 || self::bad("{$name} is too large");
        str_contains($text, '\u0000') && self::bad("{$name} must be JSON without NUL characters");

        return $text;
    }

    /** @return array<string,mixed> the columns that a request sets */
    private static function given(array $body, array $raw): array
    {
        $set = [];
        foreach (array_intersect(['name', 'description', 'strategy', 'orchestrator_config', 'settings'], array_keys($body)) as $name) {
            $set[$name] = match ($name) {
                'name' => trim((string) Lists::text($body['name'], 'name', 255)),
                'description' => Lists::text($body['description'], 'description', 20_000, false) ?? '',
                'strategy' => in_array($body['strategy'], self::STRATEGIES, true) ? $body['strategy'] : self::bad('strategy must be one of '.implode(', ', self::STRATEGIES)),
                default => self::object($raw, $name),
            };
        }

        return $set;
    }

    private function create(array $body, array $raw): Reply
    {
        ! empty($body['name']) || self::bad('name is required');
        $row = self::given($body, $raw) + ['id' => Uuid::v4(), 'description' => '', 'strategy' => 'supervisor', 'orchestrator_config' => '{}', 'settings' => '{}', 'created_at' => $now = Time::now(), 'updated_at' => $now];
        $this->own->insert('ai.orchestrations', $row);

        return Reply::json(self::shown($row), 201);
    }

    private function change(array $team, array $body, array $raw): Reply
    {
        $set = self::given($body, $raw);
        if (($set['strategy'] ?? 'supervisor') !== 'supervisor' && $this->rows($team['id']) !== []) {
            self::bad('cannot change strategy away from supervisor while enabled hooks are configured: only a supervisor has hooks. Remove them first.');
        }
        $this->own->update('ai.orchestrations', ['id' => $team['id']], $set + ['updated_at' => Time::now()]);

        return Reply::json(self::shown($this->own->one('ai.orchestrations', ['id' => $team['id']]) ?? self::bad('Orchestration not found', 404)));
    }

    // ------------------------------------------------------------------ members

    private static function member(array $row): array
    {
        return ['id' => $row['id'], 'entity_type' => $row['entity_type'], 'entity_ref_id' => $row['entity_ref_id'], 'role_description' => $row['role_description'], 'config' => Sessions::value($row['config'], new \stdClass), 'position' => (int) $row['position']];
    }

    private function members(string $team): array
    {
        return array_map(self::member(...), $this->own->all('ai.orchestration_entities', ['orchestration_id' => $team], 'position, created_at, id'));
    }

    /** A tool for the supervisor. @return array{0:string,1:string} its id and its config */
    private function tool(mixed $ref, array $raw): array
    {
        $config = json_decode($text = self::object($raw, 'config'), true) ?: [];
        if (is_string($ref) && $ref !== '' && empty($config['tool_name']) && ! isset($config['tool_id'])) {
            $config['tool_id'] = $ref;
        }
        [$name, $id] = [$config['tool_name'] ?? null, $config['tool_id'] ?? null];
        empty($name) !== empty($id) || self::bad("a tool needs either 'tool_name' (built-in) or 'tool_id' (custom) in 'config'");
        $override = $config['config_override'] ?? [];
        is_array($override) && ($override === [] || ! array_is_list($override)) || self::bad("'config_override' must be an object");
        // A rule that looks set but is never read is worse than none
        ! isset($override['rules']) || self::bad("a supervisor's tool takes no 'rules'; use a hook of the orchestration");
        if (! empty($name)) {
            is_string($name) || self::bad('unknown built-in tool');
            ! in_array($name, self::ONLY_AGENTS, true) || self::bad("{$name} works only for an agent; add an agent that has it");
            isset(Tools::own()[$name]) || self::bad('unknown built-in tool');
            // It has a name and no id, and every entity needs one
            $hash = md5("built-in tool {$name}");

            return [substr($hash, 0, 8).'-'.substr($hash, 8, 4).'-4'.substr($hash, 13, 3).'-8'.substr($hash, 17, 3).'-'.substr($hash, 20, 12), $text];
        }
        $id = Uuid::normal(is_string($id) ? $id : '') ?? self::bad("'tool_id' must be the id of a custom tool");
        $this->own->one('ai.tools', ['id' => $id]) ?? self::bad('custom tool not found');

        return [$id, Sessions::json((object) (['tool_id' => $id] + get_object_vars(json_decode($text))))];
    }

    private function entities(string $method, array $team, ?string $id, array $body, array $raw): ?Reply
    {
        if ($id === null && $method === 'GET') {
            return Reply::json(['entities' => $this->members($team['id'])]);
        }
        $position = fn () => is_int($body['position'] ?? 0) && abs($body['position'] ?? 0) < 1_000_000 ? $body['position'] ?? 0 : self::bad('position must be a number');
        $role = fn () => Lists::text($body['role_description'] ?? null, 'role_description', 20_000, false);
        if ($id === null && $method === 'POST') {
            [$type, $ref] = [$body['entity_type'] ?? null, $body['entity_ref_id'] ?? null];
            in_array($type, ['agent', 'tool'], true) && ($type === 'tool' || ! empty($ref)) || self::bad($type !== null && $type !== '' && ! in_array($type, ['agent', 'tool'], true) ? 'entity_type must be agent or tool' : 'entity_type and entity_ref_id are required');
            if ($type === 'tool') {
                [$ref, $config] = $this->tool($ref, $raw);
            } else {
                $ref = Uuid::normal(is_string($ref) ? $ref : '');
                $ref !== null && $this->own->one('ai.agents', ['id' => $ref]) !== null || self::bad('Agent not found', 404);
                $config = self::object($raw, 'config');
            }
            count($this->members($team['id'])) < self::MOST || self::bad('A team has at most '.self::MOST.' members and tools');
            $row = ['id' => Uuid::v4(), 'orchestration_id' => $team['id'], 'entity_type' => $type, 'entity_ref_id' => $ref, 'role_description' => $role(), 'config' => $config, 'position' => $position(), 'created_at' => Time::now()];
            $this->own->insert('ai.orchestration_entities', $row);

            return Reply::json(self::member($row), 201);
        }
        if ($id === null || ! in_array($method, ['PUT', 'DELETE'], true)) {
            return null;
        }
        $row = Uuid::normal($id) === null ? null : $this->own->one('ai.orchestration_entities', $match = ['id' => Uuid::normal($id), 'orchestration_id' => $team['id']]);
        $row ?? self::bad('Entity not found', 404);
        if ($method === 'DELETE') {
            $this->own->delete('ai.orchestration_entities', $match);

            return Reply::json(['deleted' => true]);
        }
        $set = [];
        if (array_key_exists('config', $body)) {
            [$set['entity_ref_id'], $set['config']] = $row['entity_type'] === 'tool' ? $this->tool(null, $raw) : [$row['entity_ref_id'], self::object($raw, 'config')];
        }
        array_key_exists('role_description', $body) && $set['role_description'] = $role();
        array_key_exists('position', $body) && $set['position'] = $position();
        $set === [] || $this->own->update('ai.orchestration_entities', $match, $set);

        return Reply::json(self::member($set + $row));
    }

    // ------------------------------------------------------------------ hooks

    /** @return list<array> those that work, as Hooks takes them */
    private function rows(string $team): array
    {
        return array_map(fn ($row) => ['config' => json_decode($row['config'], true) ?: []] + $row, $this->own->all('ai.hooks', ['orchestration_id' => $team, 'enabled' => $this->project->db->mysql ? 1 : 'true'], 'position, created_at, id'));
    }

    private function hooks(string $method, array $team, ?string $id, array $body, array $raw): ?Reply
    {
        if ($method === 'POST') {
            $team['strategy'] === 'supervisor' || self::bad('hooks are only supported for supervisor-strategy orchestrations');
            ($body['type'] ?? null) !== 'approval' || self::bad('approval hooks are not supported for orchestrations; put one on the agent whose tool needs a yes');
        }

        return (new Agents($this->project, $this->settings))->hooks($method, 'orchestration_id', $team['id'], $id === null ? null : Uuid::normal($id) ?? self::bad('Hook not found', 404), $body, $raw);
    }

    // ------------------------------------------------------------------ sessions

    private function sessions(string $method, array $team, ?string $name, bool $messages, array $body, array $raw): ?Reply
    {
        $sql = $this->project->sql(...);
        if ($name === null) {
            if ($method === 'POST') {
                $metadata = Sessions::metadata($raw['metadata'] ?? null);
                $user = $body['user_id'] ?? null;
                $user === null || ($user = Uuid::normal(is_string($user) ? $user : '')) !== null || self::bad('user_id must be a uuid');

                return Reply::json(['session_id' => $this->ledger->open($team['id'], null, $user, $metadata)[0]['session_id']], 201);
            }
            if ($method !== 'GET') {
                return null;
            }
            $rows = $this->project->db->all($sql('select s.*, (select count(*) from {ai.orchestration_runs} r where r.session_id = s.id) as run_count, (select max(coalesce(r.completed_at, r.started_at, r.created_at)) from {ai.orchestration_runs} r where r.session_id = s.id) as last_activity_at, (select r.input_messages from {ai.orchestration_runs} r where r.session_id = s.id order by r.created_at, r.id limit 1) as asked from {ai.orchestration_sessions} s where s.orchestration_id = ? order by s.created_at desc, s.id limit 100'), [$team['id']]);

            return Reply::json(['sessions' => array_map(fn ($row) => [
                'session_id' => $row['session_id'], 'run_count' => (int) $row['run_count'], 'first_message' => json_decode($row['asked'] ?? '[]', true)[0]['content'] ?? null,
                'last_activity_at' => Time::json($row['last_activity_at']), 'created_at' => Time::json($row['created_at']), 'metadata' => Sessions::value($row['metadata'], new \stdClass),
            ], $rows), 'total' => count($rows)]);
        }
        Sessions::check($name);
        $row = $this->own->one('ai.orchestration_sessions', ['session_id' => $name, 'orchestration_id' => $team['id']]) ?? self::bad('Session not found', 404);
        if ($method === 'GET' && $messages) {
            return $this->messages($row);
        }
        if ($method === 'GET') {
            $about = $this->project->db->one($sql('select count(*) as runs, max(coalesce(completed_at, started_at, created_at)) as last_at from {ai.orchestration_runs} where session_id = ?'), [$row['id']]);

            return Reply::json([
                'session_id' => $row['session_id'], 'orchestration_id' => $row['orchestration_id'], 'user_id' => $row['user_id'], 'metadata' => Sessions::value($row['metadata'], new \stdClass),
                'run_count' => (int) $about['runs'], 'last_activity_at' => Time::json($about['last_at']), 'created_at' => Time::json($row['created_at']),
            ]);
        }
        if ($method !== 'DELETE' || $messages) {
            return null;
        }
        $this->ledger->settle();
        $this->project->db->transaction(function () use ($row, $sql) {
            $runs = $this->project->db->all($sql('select id, status from {ai.orchestration_runs} where session_id = ? for update'), [$row['id']]);
            ! in_array('running', array_column($runs, 'status'), true) || self::bad('A run of this session is still going; try again later', 409);
            // The members' runs know their parent, but do not go with it by themselves
            $runs === [] || $this->own->delete('ai.agent_runs', ['parent_orchestration_run_id' => array_column($runs, 'id')]);
            $this->own->delete('ai.orchestration_sessions', ['id' => $row['id']]);
        });

        return Reply::json(['deleted' => true]);
    }

    /** @param list<string> $runs @return array<string,list<array>> what their members did, as Sessions shows it */
    private function below(array $runs): array
    {
        $rows = $runs === [] ? [] : $this->own->all('ai.agent_runs', ['parent_orchestration_run_id' => $runs], 'created_at, id');
        $all = [];
        foreach ((new Sessions($this->project))->runs($rows) as $at => $run) {
            $all[$rows[$at]['parent_orchestration_run_id']][] = $run;
        }

        return $all;
    }

    private function messages(array $session): Reply
    {
        $this->ledger->settle();
        $rows = $this->own->all('ai.orchestration_runs', ['session_id' => $session['id']], 'created_at, id');
        $below = $this->below(array_column($rows, 'id'));
        $messages = $events = $calls = [];
        foreach ($rows as $row) {
            foreach (json_decode($row['input_messages'] ?? '[]', true) ?: [] as $message) {
                $messages[] = ['role' => $message['role'] ?? 'user', 'content' => $message['content'] ?? ''];
            }
            [$own, $cited] = self::told($row['events']);
            $made = array_merge(...array_column($below[$row['id']] ?? [], 'tool_calls'));
            array_push($events, ...$own);
            array_push($calls, ...$made);
            $text = (string) $row['content'] !== '' ? $row['content'] : ($row['error'] !== null ? "Error: {$row['error']}" : null);
            if ($text === null) {
                continue;
            }
            $message = ['role' => 'assistant', 'content' => $text, 'run_id' => $row['run_id']];
            if ($row['reasoning_requested']) {
                $thought = array_filter(array_map(fn ($event) => $event->type === 'reasoning' && ! isset($event->agent_id) ? $event->content ?? '' : '', $own));
                $message += ['reasoning_requested' => true, 'reasoning' => ['summary_text' => $thought === [] ? null : implode("\n\n", $thought), 'thinking_blocks' => []]];
                if ($row['started_at'] !== null && $row['completed_at'] !== null) {
                    $message['reasoning_duration_ms'] = (int) round(1000 * ((float) (new \DateTimeImmutable($row['completed_at']))->format('U.u') - (float) (new \DateTimeImmutable($row['started_at']))->format('U.u')));
                }
            }
            $messages[] = $message + array_filter(['citations' => $cited, 'events' => $own, 'tool_calls' => $made]);
        }

        return Reply::json(['session_id' => $session['session_id'], 'messages' => $messages, 'events' => $events, 'tool_calls' => $calls]);
    }

    /** @return array{0:list<\stdClass>,1:list<\stdClass>} the events, and what was cited, where an empty object is still one */
    private static function told(?string $events): array
    {
        $own = $cited = [];
        foreach (Sessions::value($events, []) as $event) {
            ($event->type ?? null) === Ledger::CITED ? $cited = $event->citations : $own[] = $event;
        }

        return [$own, $cited];
    }

    // ------------------------------------------------------------------ runs

    private function run(string $id): Reply
    {
        Sessions::check($id);
        $this->ledger->settle();
        $row = $this->own->one('ai.orchestration_runs', ['run_id' => $id]) ?? self::bad('Run not found', 404);
        [$events, $cited] = self::told($row['events']);
        $usage = array_map(intval(...), array_filter(array_intersect_key($row, ['prompt_tokens' => 1, 'completion_tokens' => 1, 'reasoning_tokens' => 1, 'cached_tokens' => 1, 'cache_creation_tokens' => 1, 'total_tokens' => 1]), fn ($count) => $count !== null));

        return Reply::json([
            'run_id' => $row['run_id'], 'orchestration_id' => $row['orchestration_id'], 'status' => $row['status'], 'content' => $row['content'], 'events' => $events, 'citations' => $cited, 'usage' => $usage === [] ? null : $usage,
            'model' => $row['model'], 'error' => $row['error'], 'started_at' => Time::json($row['started_at']), 'completed_at' => Time::json($row['completed_at']),
            'child_runs' => array_map(fn ($run) => array_intersect_key($run, ['run_id' => 1, 'agent_id' => 1, 'status' => 1, 'steps' => 1, 'content' => 1, 'error' => 1, 'events' => 1, 'tool_calls' => 1, 'usage' => 1, 'model' => 1, 'waiting_for_approval' => 1, 'approval_id' => 1]), $this->below([$row['id']])[$row['id']] ?? []),
        ]);
    }

    private function start(array $team, array $body): Reply
    {
        $members = $tools = [];
        foreach ($this->own->all('ai.orchestration_entities', ['orchestration_id' => $team['id']], 'position, created_at, id') as $row) {
            $config = json_decode($row['config'] ?? '{}', true) ?: [];
            if ($row['entity_type'] === 'tool') {
                $tools[] = ['tool_type' => isset($config['tool_id']) ? 'custom' : 'builtin', 'tool_name' => $config['tool_name'] ?? 'a tool', 'tool_id' => $config['tool_id'] ?? null, 'config_override' => json_encode($config['config_override'] ?? new \stdClass)];
            } elseif (($agent = $this->own->one('ai.agents', ['id' => $row['entity_ref_id']])) !== null) {
                $members[] = ['row' => $row, 'agent' => $agent, 'config' => $config];
            }
        }
        $members !== [] || self::bad('This team has no members. Add an agent to it first.');
        $keys = new Keys($this->project);
        $bases = $this->bases($body['runtime_knowledge_bases'] ?? null, array_column(array_column($members, 'agent'), 'id'), $keys);
        $run = new Run($this->project, $this->settings, $keys, $team, $members, $tools, $team['strategy'] === 'supervisor' ? $this->rows($team['id']) : []);
        $job = $run->prepare($body, $bases, $this->ledger);

        return Api::streamed(fn (\Closure $say) => $run->run($job, $say));
    }

    /** @param list<string> $members ids of the agents @return list<array{agents:?list<string>,base:array}> */
    private function bases(mixed $given, array $members, Keys $keys): array
    {
        if ($given === null) {
            return [];
        }
        is_array($given) && array_is_list($given) && $given !== [] || self::bad("'runtime_knowledge_bases' must be a non-empty list of objects");
        count($given) <= 10 || self::bad("'runtime_knowledge_bases' accepts at most 10 entries");
        $check = new Given($this->project, $this->settings, $keys);
        $all = $seen = [];
        foreach ($given as $one) {
            $agents = null;
            if (is_array($one) && array_key_exists('agent_ids', $one)) {
                is_array($one['agent_ids']) && array_is_list($one['agent_ids']) && $one['agent_ids'] !== [] || self::bad("'agent_ids' must be a non-empty list of agent ids");
                $agents = array_values(array_unique(array_map(fn ($id) => Uuid::normal(is_string($id) ? $id : '') ?? self::bad("'agent_ids' must be a non-empty list of agent ids"), $one['agent_ids'])));
                ($more = array_diff($agents, $members)) === [] || self::bad('not an agent of this orchestration: '.implode(', ', $more));
                unset($one['agent_ids']);
            }
            [$base] = $check->runtime([$one]);
            foreach ($agents ?? $members as $agent) {
                ! isset($seen[$base['id']][$agent]) || self::bad("duplicate knowledge base id for the same agent: {$base['id']}");
                $seen[$base['id']][$agent] = true;
            }
            $all[] = ['agents' => $agents, 'base' => $base];
        }

        return $all;
    }
}
