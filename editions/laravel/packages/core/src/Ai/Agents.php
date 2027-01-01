<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Agents, and what is put on them: tools, MCP servers and hooks */
final class Agents
{
    private Own $own;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
    }

    private static function bad(string $message, int $status = 400): never
    {
        throw new Fail($status, $status === 409 ? 'conflict' : ($status === 404 ? 'not_found' : 'bad_request'), $message);
    }

    /** @param \Closure(string):?string|null $check what is wrong with the text */
    private static function text(array $body, string $name, int $most, bool $needed = true): ?string
    {
        $value = $body[$name] ?? null;
        if ($value === null && ! $needed) {
            return null;
        }
        if (! is_string($value) || ($needed && trim($value) === '')) {
            self::bad("{$name} must be text");
        }

        return mb_strlen($value) <= $most ? $value : self::bad("{$name} is limited to {$most} characters");
    }

    /** @param mixed $value of the request, where an object inside is still one */
    private static function object(mixed $value, string $name): string
    {
        if ($value === null) {
            return '{}';
        }
        if (! $value instanceof \stdClass) {
            self::bad("{$name} must be an object");
        }
        $text = Sessions::json($value);

        return strlen($text) <= 200_000 ? $text : self::bad("{$name} is too large");
    }

    public function find(string $id): array
    {
        $id = Uuid::normal($id);

        return ($id === null ? null : $this->own->one('ai.agents', ['id' => $id])) ?? self::bad('Agent not found', 404);
    }

    private static function shown(array $row): array
    {
        return ['id' => $row['id'], 'name' => $row['name'], 'model' => $row['model'], 'system_prompt' => $row['system_prompt'], 'settings' => Sessions::value($row['settings'], new \stdClass), 'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at'])];
    }

    /** @param array<string,mixed> $body with lists and objects as PHP has them @param array<string,mixed> $raw with objects as objects */
    public function answer(string $method, string $path, array $body, array $raw, Request $request): ?Reply
    {
        if ($path === '') {
            return match ($method) {
                'GET' => $this->list($request),
                'POST' => $this->create($body, $raw),
                default => null,
            };
        }
        if (! preg_match('#^/([^/]+)(?:/(stats|tools|mcp-servers|hooks|knowledge-bases)(?:/([^/]+)(/tools)?)?)?$#D', $path, $m)) {
            return null;
        }
        $agent = $this->find($m[1]);
        $id = isset($m[3]) ? Uuid::normal($m[3]) ?? '' : null;

        return match ($m[2] ?? '') {
            '' => match ($method) {
                'GET' => Reply::json(self::shown($agent)),
                'PATCH', 'PUT' => $this->change($agent, $body, $raw),
                'DELETE' => $this->remove('ai.agents', ['id' => $agent['id']], '', ['message' => 'Agent deleted']),
                default => null,
            },
            'stats' => $method === 'GET' && $id === null ? $this->stats($agent) : null,
            'tools' => isset($m[4]) ? null : $this->tools($method, $agent, $id, $body, $raw),
            'mcp-servers' => $this->servers($method, $agent, $id, isset($m[4]), $body, $raw),
            'hooks' => isset($m[4]) ? null : $this->hooks($method, 'agent_id', $agent['id'], $id, $body, $raw),
            default => isset($m[4]) ? null : $this->bases($method, $agent, $id, $body, $raw),
        };
    }

    private function remove(string $table, array $match, string $missing, array $answer = ['deleted' => true]): Reply
    {
        if ($this->own->one($table, $match) === null) {
            self::bad($missing, 404);
        }
        $this->own->delete($table, $match);

        return Reply::json($answer);
    }

    private function list(Request $request): Reply
    {
        [$limit, $offset] = [Sessions::number($request, 'limit', 50, 1, 100), Sessions::number($request, 'offset', 0, 0, PHP_INT_MAX)];
        $sort = $request->param('sort') ?: 'created_at';
        $order = strtolower($request->param('order') ?: 'desc');
        in_array($sort, $known = ['created_at', 'last_run_at', 'name', 'updated_at'], true) || self::bad("Invalid sort '{$sort}'. Allowed: ".implode(', ', $known));
        in_array($order, ['asc', 'desc'], true) || self::bad("Invalid order '{$order}'. Allowed: asc, desc");
        $where = '';
        $params = [];
        if (($search = mb_substr(trim($request->param('q') ?? ''), 0, 200)) !== '') {
            $where = " where lower(a.name) like ? escape '!'";
            $params[] = '%'.str_replace(['!', '%', '_'], ['!!', '!%', '!_'], mb_strtolower($search)).'%';
        }
        $total = (int) $this->project->db->value($this->project->sql("select count(*) from {ai.agents} a{$where}"), $params);
        $by = $sort === 'last_run_at' ? "case when last_run_at is null then 1 else 0 end, last_run_at {$order}" : "a.{$sort} {$order}";
        $inner = "select a.*, (select count(*) from {ai.agent_sessions} s where s.agent_id = a.id) as session_count, (select count(*) from {ai.agent_runs} r where r.agent_id = a.id) as total_runs, (select max(r.created_at) from {ai.agent_runs} r where r.agent_id = a.id) as last_run_at from {ai.agents} a{$where}";
        $rows = $this->project->db->all($this->project->sql("select a.* from ({$inner}) as a order by {$by}, a.id limit {$limit} offset {$offset}"), $params);

        return Reply::json(['agents' => array_map(fn ($row) => self::shown($row) + ['session_count' => (int) $row['session_count'], 'total_runs' => (int) $row['total_runs'], 'last_run_at' => Time::json($row['last_run_at'])], $rows), 'total' => $total, 'limit' => $limit, 'offset' => $offset]);
    }

    /** @return array<string,mixed> the columns that a request sets */
    private function given(array $body, array $raw): array
    {
        $set = [];
        if (array_key_exists('name', $body)) {
            $set['name'] = trim(self::text($body, 'name', 255));
        }
        if (array_key_exists('model', $body)) {
            $set['model'] = trim(self::text($body, 'model', 255));
            Models::of($set['model']);
        }
        if (array_key_exists('system_prompt', $body)) {
            $set['system_prompt'] = self::text($body, 'system_prompt', 500_000, false);
        }
        if (array_key_exists('settings', $body)) {
            $set['settings'] = self::object($raw['settings'], 'settings');
        }

        return $set;
    }

    private function create(array $body, array $raw): Reply
    {
        ! empty($body['name']) || self::bad('Name is required');
        $now = Time::now();
        $row = ['id' => Uuid::v4()] + $this->given(array_filter($body, fn ($one) => $one !== null), $raw) + ['model' => $this->settings->get('AGENT_DEFAULT_MODEL'), 'system_prompt' => null, 'settings' => '{}', 'created_at' => $now, 'updated_at' => $now];
        $this->own->insert('ai.agents', $row);

        return Reply::json(self::shown($row), 201);
    }

    private function change(array $agent, array $body, array $raw): Reply
    {
        $set = $this->given($body, $raw);
        $set !== [] || self::bad($body === [] ? 'No data provided' : 'No valid fields to update');
        $this->own->update('ai.agents', ['id' => $agent['id']], $set + ['updated_at' => Time::now()]);

        return Reply::json(self::shown($this->find($agent['id'])));
    }

    private function stats(array $agent): Reply
    {
        $by = [];
        foreach ($this->project->db->all($this->project->sql('select status, count(*) as n from {ai.agent_runs} where agent_id = ? group by status'), [$agent['id']]) as $row) {
            $by[$row['status']] = (int) $row['n'];
        }

        return Reply::json(['agent_id' => $agent['id'], 'session_count' => (int) $this->project->db->value($this->project->sql('select count(*) from {ai.agent_sessions} where agent_id = ?'), [$agent['id']]), 'total_runs' => array_sum($by), 'runs_by_status' => (object) $by]);
    }

    // ------------------------------------------------------------------ tools

    /** What is wrong with the settings of a tool on an agent */
    private function checkTool(string $name, array $config): void
    {
        foreach (is_array($config['schemas'] ?? []) ? $config['schemas'] ?? [] : self::bad('schemas must be an object') as $schema => $tables) {
            ! Database::closed((string) $schema) || self::bad("System schema '{$schema}' is not allowed");
            is_array($tables) && array_filter($tables, fn ($one) => ! is_string($one) || $one === '') === [] || self::bad("Invalid table names in schema '{$schema}'");
        }
        $rules = $config['rules'] ?? [];
        is_array($rules) && array_is_list($rules) || self::bad('rules must be a list');
        foreach ($rules as $at => $rule) {
            if (($wrong = Rules::wrong($rule)) !== null) {
                self::bad("rule at index {$at}: {$wrong}");
            }
        }
    }

    private function tools(string $method, array $agent, ?string $id, array $body, array $raw): ?Reply
    {
        $shown = fn (array $row) => ['id' => $row['id'], 'agent_id' => $row['agent_id'], 'tool_type' => $row['tool_type'], 'tool_name' => $row['tool_name'], 'tool_id' => $row['tool_id'], 'config_override' => Sessions::value($row['config_override'], new \stdClass), 'created_at' => Time::json($row['created_at'])];
        if ($id === null && $method === 'GET') {
            return Reply::json(['tools' => array_map($shown, $this->own->all('ai.agent_tools', ['agent_id' => $agent['id']], 'created_at, id'))]);
        }
        if ($id === null && $method === 'POST') {
            ! empty($body['tool_type']) && ! empty($body['tool_name']) || self::bad('tool_type and tool_name are required');
            in_array($body['tool_type'], ['builtin', 'custom'], true) || self::bad('tool_type must be builtin or custom');
            $name = self::text($body, 'tool_name', 255);
            $tool = null;
            if ($body['tool_type'] === 'builtin') {
                isset(Tools::own()[$name]) || self::bad("There is no built-in tool called {$name} in this edition");
            } else {
                $tool = Uuid::normal(is_string($body['tool_id'] ?? null) ? $body['tool_id'] : '') ?? self::bad('tool_id must name a custom tool');
                $this->own->one('ai.tools', ['id' => $tool]) ?? self::bad('Tool not found', 404);
            }
            $config = self::object($raw['config_override'] ?? null, 'config_override');
            $this->checkTool($name, $body['config_override'] ?? []);
            $row = ['id' => Uuid::v4(), 'agent_id' => $agent['id'], 'tool_id' => $tool, 'tool_type' => $body['tool_type'], 'tool_name' => $name, 'config_override' => $config, 'created_at' => Time::now()];
            $this->own->insert('ai.agent_tools', $row);

            return Reply::json($shown($row), 201);
        }
        $match = ['id' => $id, 'agent_id' => $agent['id']];
        if ($id !== null && $method === 'DELETE') {
            return $this->remove('ai.agent_tools', $match, 'Assignment not found');
        }
        if ($id !== null && $method === 'PATCH') {
            $row = $this->own->one('ai.agent_tools', $match) ?? self::bad('Tool assignment not found', 404);
            if (array_key_exists('config_override', $body)) {
                $config = self::object($raw['config_override'], 'config_override');
                $this->checkTool($row['tool_name'], $body['config_override'] ?? []);
                $this->own->update('ai.agent_tools', $match, ['config_override' => $config]);
            }

            return Reply::json($shown($this->own->one('ai.agent_tools', $match)));
        }

        return null;
    }

    // ------------------------------------------------------------------ MCP servers

    private function servers(string $method, array $agent, ?string $id, bool $tools, array $body, array $raw): ?Reply
    {
        $headers = new Headers($this->project);
        $shown = fn (array $row) => ['id' => $row['id'], 'agent_id' => $row['agent_id'], 'name' => $row['name'], 'transport' => $row['transport'], 'url' => $row['url'], 'headers' => $headers->shown($row), 'config' => Sessions::value($row['config'], new \stdClass), 'enabled' => (bool) $row['enabled'], 'citation_mapping' => Sessions::value($row['citation_mapping'], null), 'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at'])];
        if ($id === null && $method === 'GET') {
            return Reply::json(['mcp_servers' => array_map($shown, $this->own->all('ai.agent_mcp_servers', ['agent_id' => $agent['id']], 'created_at, id'))]);
        }
        $match = ['id' => $id, 'agent_id' => $agent['id']];
        $row = $id === null ? null : $this->own->one('ai.agent_mcp_servers', $match) ?? self::bad('MCP server not found', 404);
        if ($row !== null && $tools) {
            if ($method !== 'GET') {
                return null;
            }
            try {
                return Reply::json(['tools' => array_map(fn ($tool) => ['input_schema' => (object) $tool['input_schema']] + $tool, (new Mcp($row['url'], $headers->needed($row), 10, $this->project->url()))->tools())]);
            } catch (\RuntimeException $error) {
                throw new Fail(502, 'mcp', mb_strcut($error->getMessage(), 0, 500));
            }
        }
        if ($row !== null && $method === 'DELETE') {
            return $this->remove('ai.agent_mcp_servers', $match, '');
        }
        if (! ($row === null && $method === 'POST') && ! ($row !== null && $method === 'PUT')) {
            return null;
        }
        if ($row === null) {
            ! empty($body['name']) && ! empty($body['url']) || self::bad('name and url are required');
        }
        $body !== [] || self::bad('No data provided');
        $set = [];
        if (array_key_exists('citation_mapping', $body)) {
            ($wrong = Citations::wrong($body['citation_mapping'])) === null || self::bad($wrong);
            $set['citation_mapping'] = $body['citation_mapping'] === null ? null : self::object($raw['citation_mapping'], 'citation_mapping');
        }
        if (array_key_exists('name', $body)) {
            $set['name'] = self::text($body, 'name', 255);
        }
        if (array_key_exists('url', $body)) {
            $set['url'] = trim(self::text($body, 'url', 2000));
            preg_match('#^https?://[^\s/]+\S*$#iD', $set['url']) || self::bad('url must be an http or https address');
            if ($set['url'] !== ($row['url'] ?? null) && ($why = Outside::wrong($set['url'], $this->project->url())) !== null) {
                self::bad("url: {$why}");
            }
        }
        if (array_key_exists('transport', $body)) {
            in_array($body['transport'], ['http', 'streamable_http', 'streamable-http', 'sse'], true) || self::bad('transport must be http');
            $set['transport'] = $body['transport'];
        }
        if (array_key_exists('config', $body)) {
            $set['config'] = self::object($raw['config'], 'config');
        }
        if (array_key_exists('enabled', $body)) {
            is_bool($body['enabled']) || self::bad('enabled must be a boolean');
            $set['enabled'] = $body['enabled'] ? 'true' : 'false';
            $this->project->db->mysql && $set['enabled'] = (int) $body['enabled'];
        }
        $id ??= $match['id'] = Uuid::v4();
        if (array_key_exists('headers', $body) || ($row !== null && isset($set['url']))) {
            $given = array_key_exists('headers', $body) ? json_decode(self::object($raw['headers'], 'headers'), true) : null;
            $set['headers'] = $headers->change($id, $set['url'] ?? $row['url'], $row, $given);
        }
        $same = isset($set['name']) ? $this->own->one('ai.agent_mcp_servers', ['agent_id' => $agent['id'], 'name' => $set['name']]) : null;
        $same === null || $same['id'] === $id || self::bad('MCP server with this name already exists for agent', 409);
        $now = Time::now();
        if ($row === null) {
            $this->own->insert('ai.agent_mcp_servers', ['id' => $id, 'agent_id' => $agent['id']] + $set + ['created_at' => $now, 'updated_at' => $now]);
        } else {
            $this->own->update('ai.agent_mcp_servers', $match, $set + ['updated_at' => $now]);
        }

        return Reply::json($shown($this->own->one('ai.agent_mcp_servers', $match)), $row === null ? 201 : 200);
    }

    // ------------------------------------------------------------------ knowledge bases

    private function bases(string $method, array $agent, ?string $id, array $body, array $raw): ?Reply
    {
        $shown = fn (array $row) => ['id' => $row['id'], 'agent_id' => $row['agent_id'], 'knowledge_base_id' => $row['knowledge_base_id'], 'config' => Sessions::value($row['config'], new \stdClass)];
        if ($id === null && $method === 'GET') {
            return Reply::json(['knowledge_bases' => array_map($shown, $this->own->all('ai.agent_knowledge_bases', ['agent_id' => $agent['id']], 'created_at, id'))]);
        }
        if ($id !== null && $method === 'DELETE') {
            return $this->remove('ai.agent_knowledge_bases', ['id' => $id, 'agent_id' => $agent['id']], 'Assignment not found');
        }
        if ($id !== null || $method !== 'POST') {
            return null;
        }
        ! empty($body['knowledge_base_id']) || self::bad('knowledge_base_id is required');
        $base = is_string($body['knowledge_base_id']) ? Uuid::normal($body['knowledge_base_id']) : null;
        $base !== null && $this->own->one('ai.knowledge_bases', ['id' => $base]) !== null || self::bad('Knowledge base not found', 404);
        $config = $body['config'] ?? [];
        is_array($config) && ($config === [] || ! array_is_list($config)) || self::bad('config must be an object');
        // The same limits as for a search, so that an agent does not fail on them later
        Knowledge\Bases::asked(['id' => $base] + $config);
        $row = ['id' => Uuid::v4(), 'agent_id' => $agent['id'], 'knowledge_base_id' => $base, 'config' => ($raw['config'] ?? null) === null ? '{}' : self::object($raw['config'], 'config'), 'created_at' => Time::now()];
        $this->own->one('ai.agent_knowledge_bases', ['agent_id' => $agent['id'], 'knowledge_base_id' => $base]) === null || self::bad('KB already assigned to this agent', 409);
        try {
            $this->project->db->transaction(fn () => $this->own->insert('ai.agent_knowledge_bases', $row));
        } catch (\Socket\Core\Db\DbError $error) {
            throw $error->sqlstate === '23505' ? new Fail(409, 'conflict', 'KB already assigned to this agent') : $error;
        }

        return Reply::json($shown($row), 201);
    }

    // ------------------------------------------------------------------ hooks

    /** @param string $of agent_id, or orchestration_id for those of a team */
    public function hooks(string $method, string $of, string $owner, ?string $id, array $body, array $raw): ?Reply
    {
        $shown = fn (array $row) => ['id' => $row['id'], $of => $row[$of], 'event' => $row['event'], 'matcher' => $row['matcher'], 'type' => $row['type'], 'config' => Sealed::shown('hook', Sessions::value($row['config'], new \stdClass)), 'enabled' => (bool) $row['enabled'], 'position' => (int) $row['position'], 'created_at' => Time::json($row['created_at'])];
        if ($id === null && $method === 'GET') {
            return Reply::json(['hooks' => array_map($shown, $this->own->all('ai.hooks', [$of => $owner], 'position, created_at, id'))]);
        }
        if ($id !== null && $method === 'DELETE') {
            return $this->remove('ai.hooks', ['id' => $id, $of => $owner], 'Hook not found');
        }
        if ($id !== null || $method !== 'POST') {
            return null;
        }
        ! empty($body['event']) && ! empty($body['type']) && isset($body['config']) || self::bad('event, type, and config are required');
        is_string($body['event']) && is_string($body['type']) || self::bad('event and type must be text');
        if (($wrong = Hooks::wrong($body['event'], $body['type'], $body['config'], $body['matcher'] ?? null)) !== null) {
            self::bad($wrong);
        }
        if ($body['type'] === 'http' && ($wrong = Outside::wrong((string) $body['config']['url'], $this->project->url())) !== null) {
            self::bad("config.url: {$wrong}");
        }
        $row = ['id' => Uuid::v4(), $of => $owner, 'event' => $body['event'], 'matcher' => self::text($body, 'matcher', 255, false), 'type' => $body['type'], 'config' => self::object($raw['config'], 'config'), 'enabled' => ($body['enabled'] ?? true) !== false, 'position' => is_int($body['position'] ?? null) ? $body['position'] : 0, 'created_at' => Time::now()];
        $row['type'] !== 'http' || $row['config'] = (new Sealed($this->project))->close('hook', $row['id'], $row['config']);
        $this->own->insert('ai.hooks', ['enabled' => $this->project->db->mysql ? (int) $row['enabled'] : ($row['enabled'] ? 'true' : 'false')] + $row);

        return Reply::json($shown($row), 201);
    }
}
