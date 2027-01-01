<?php

namespace Socket\Core\Ai\Flow;

use Socket\Core\Ai\Knowledge\Lists;
use Socket\Core\Ai\Refused;
use Socket\Core\Ai\Sealed;
use Socket\Core\Ai\Sessions;
use Socket\Core\Ai\Settings;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Jobs\CronLine;
use Socket\Core\Project;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Workflows as the API and the dashboard see them: kept, changed, switched on, and run by hand, by a webhook or by the clock */
final class Flows
{
    /** A run whose server says nothing for so long has lost its server */
    private const GONE = 90;

    /** How long a run may take: asked for by hand or by a webhook, with a stream, and by the clock */
    private const SECONDS = 300;

    private const PATIENT = 600;

    private const BLOCKS = 500;

    private const EDGES = 2000;

    private const SIZE = 1_000_000;

    private Own $own;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
    }

    private static function bad(string $message, string $code = 'VALIDATION_ERROR', int $status = 400, array $more = []): never
    {
        throw new Refused($status, ['error' => $message, 'error_code' => $code] + $more);
    }

    private function find(string $id): array
    {
        $id = Uuid::normal(rawurldecode($id));

        return ($id === null ? null : $this->own->one('ai.workflows', ['id' => $id])) ?? self::bad('Workflow not found', 'WORKFLOW_NOT_FOUND', 404);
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
        if (! preg_match('#^/([^/]+)(?:/(graph|deploy|undeploy|arm|execute|execute/stream|executions)(?:/([^/]+)/logs)?)?$#D', $path, $m) || (isset($m[3]) && $m[2] !== 'executions')) {
            return null;
        }
        $row = $this->find($m[1]);

        return match ($method.' '.($m[2] ?? '').(isset($m[3]) ? '/logs' : '')) {
            'GET ' => Reply::json(self::shown($row) + $this->graph($row['id'], true)),
            'PATCH ' => $this->change($row, $body, $raw),
            'DELETE ' => $this->own->delete('ai.workflows', ['id' => $row['id']]) >= 0 ? Reply::none() : null,
            'PUT graph' => $this->save($row, $body, $raw),
            'POST deploy' => $this->deploy($row),
            'POST undeploy' => $this->set($row, ['state' => 'internal', 'webhook_armed_until' => null, 'schedule_config' => null, 'last_scheduled_at' => null], ['ok' => true, 'state' => 'internal']),
            'POST arm' => $this->set($row, ['webhook_armed_until' => $until = Time::in(600)], ['ok' => true, 'armed_until' => Time::json($until)]),
            'POST execute' => $this->execute($row, $body),
            'POST execute/stream' => $this->stream($row, $body),
            'GET executions' => $this->executions($row, $request),
            'GET executions/logs' => $this->logs($row, $m[3]),
            default => null,
        };
    }

    private function set(array $row, array $set, array $answer): Reply
    {
        $this->own->update('ai.workflows', ['id' => $row['id']], $set);

        return Reply::json($answer);
    }

    private static function shown(array $row): array
    {
        return [
            'id' => $row['id'], 'name' => $row['name'], 'description' => $row['description'], 'variables' => Sessions::value($row['variables'], new \stdClass), 'version' => (int) $row['version'], 'color' => $row['color'],
            'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at']), 'state' => $row['state'], 'schedule_config' => Sessions::value($row['schedule_config'], null),
        ];
    }

    private function list(Request $request): Reply
    {
        $asked = Lists::asked($request, ['created_at', 'name', 'updated_at', 'last_execution_at']);
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        $where = $asked['like'] === null ? '' : "where lower(w.name) like ? escape '!'";
        $params = $asked['like'] === null ? [] : [$asked['like']];
        $order = str_starts_with($asked['order'], 'last_execution_at') ? "case when last_execution_at is null then 1 else 0 end, {$asked['order']}" : "w.{$asked['order']}";
        $rows = $db->all($sql("select * from (select w.*, (select count(*) from {ai.workflow_executions} e where e.workflow_id = w.id) as execution_count, (select max(e.created_at) from {ai.workflow_executions} e where e.workflow_id = w.id) as last_execution_at from {ai.workflows} w {$where}) w order by {$order}, w.id limit {$asked['limit']} offset {$asked['offset']}"), $params);

        return Reply::json([
            'workflows' => array_map(fn ($row) => self::shown($row) + ['execution_count' => (int) $row['execution_count'], 'last_execution_at' => Time::json($row['last_execution_at'])], $rows),
            'total' => (int) $db->value($sql("select count(*) from {ai.workflows} w {$where}"), $params), 'limit' => $asked['limit'], 'offset' => $asked['offset'],
        ]);
    }

    private function fields(array $body, array $raw): array
    {
        $set = [];
        array_key_exists('name', $body) && $set['name'] = Lists::text($body['name'], 'name', 255);
        array_key_exists('description', $body) && $set['description'] = Lists::text($body['description'], 'description', 20_000, false);
        array_key_exists('color', $body) && $set['color'] = Lists::text($body['color'], 'color', 50, false);
        if (array_key_exists('variables', $body)) {
            $set['variables'] = Sessions::json($raw['variables'] ?? new \stdClass);
            str_starts_with($set['variables'], '{') && strlen($set['variables']) <= self::SIZE || self::bad('variables must be an object');
        }

        return $set;
    }

    private function create(array $body, array $raw): Reply
    {
        empty($body['name']) && self::bad('Name is required');
        $set = $this->fields($body, $raw);
        $now = Time::now();
        $this->own->insert('ai.workflows', ['id' => $id = Uuid::v4()] + $set + ['variables' => '{}', 'created_at' => $now, 'updated_at' => $now]);

        return Reply::json(['id' => $id, 'name' => $set['name']], 201);
    }

    private function change(array $row, array $body, array $raw): Reply
    {
        $set = $this->fields($body, $raw);
        $set === [] && self::bad('No fields to update');

        return $this->set($row, $set + ['updated_at' => Time::now()], ['ok' => true]);
    }

    // ------------------------------------------------------------------ the picture of blocks and lines

    /** @param bool $shown for whoever reads it, with objects as objects @return array{blocks:list<array>,edges:list<array>} */
    private function graph(string $id, bool $shown = false): array
    {
        return [
            'blocks' => array_map(fn ($row) => [
                'id' => (string) $row['id'], 'type' => $row['type'], 'name' => (string) $row['name'], 'position' => ['x' => (float) $row['position_x'], 'y' => (float) $row['position_y']],
                'config' => $shown ? $this->open($row) : (json_decode($row['config'], true) ?: []), 'enabled' => (bool) $row['enabled'],
            ], $this->own->all('ai.workflow_blocks', ['workflow_id' => $id], 'place, id')),
            'edges' => array_map(fn ($row) => ['id' => $row['id'], 'source' => (string) $row['source_block_id'], 'target' => (string) $row['target_block_id'], 'sourceHandle' => $row['source_handle'], 'targetHandle' => $row['target_handle'], 'condition' => $row['condition']], $this->own->all('ai.workflow_edges', ['workflow_id' => $id], 'place, id')),
        ];
    }

    /** The config of a block for the editor: headers by name, and the secret of a webhook, which somebody has to copy */
    private function open(array $row): mixed
    {
        $config = Sealed::shown('block', Sessions::value($row['config'], new \stdClass));
        if ($config instanceof \stdClass && isset($config->webhook_secret)) {
            $config->webhook_secret = (new Sealed($this->project))->secret($row['workflow_id'], $row['webhook_id'], $config->webhook_secret) ?? '';
        }

        return $config;
    }

    private function save(array $row, array $body, array $raw): Reply
    {
        $lists = [];
        foreach (['blocks' => self::BLOCKS, 'edges' => self::EDGES] as $what => $most) {
            $lists[$what] = $body[$what] ?? [];
            is_array($lists[$what]) && array_is_list($lists[$what]) || self::bad("{$what} must be a list");
            count($lists[$what]) <= $most || self::bad("A workflow holds at most {$most} {$what}");
        }
        $now = Time::now();
        $short = fn (mixed $value, int $most) => is_scalar($value) && $value !== '' ? mb_substr((string) $value, 0, $most) : null;
        $blocks = $edges = $hooks = [];
        foreach ($lists['blocks'] as $at => $block) {
            is_array($block) && isset($block['id'], $block['type']) && is_scalar($block['id']) && is_string($block['type']) || self::bad("Each block must have 'id' and 'type'");
            $id = (string) $block['id'];
            $id !== '' && strlen($id) <= 100 && mb_check_encoding($id, 'UTF-8') || self::bad('The id of a block must be text of at most 100 characters');
            isset($blocks[$id]) && self::bad("Two blocks have the id {$id}");
            $type = Blocks::ALSO[$block['type']] ?? $block['type'];
            in_array($type, Blocks::KINDS, true) || self::bad("Unknown block type: {$block['type']}");
            $config = $raw['blocks'][$at]->config ?? new \stdClass;
            $config = Sessions::json($config === [] ? new \stdClass : $config);
            str_starts_with($config, '{') || self::bad("The config of the block {$id} must be an object");
            strlen($config) <= self::SIZE || self::bad("The config of the block {$id} is too large");
            $hook = $type === 'webhook' && is_string($block['config']['webhook_id'] ?? null) ? Uuid::normal($block['config']['webhook_id']) : null;
            $hook === null || ! isset($hooks[$hook]) || self::bad('Two webhook blocks have the same webhook_id');
            $hook === null || $hooks[$hook] = true;
            $place = fn (string $axis) => is_numeric($block['position'][$axis] ?? null) ? max(-1e9, min(1e9, (float) $block['position'][$axis])) : 0;
            $blocks[$id] = ['id' => $id, 'workflow_id' => $row['id'], 'type' => $type, 'name' => $short($block['name'] ?? '', 255) ?? '', 'position_x' => $place('x'), 'position_y' => $place('y'), 'config' => $config, 'enabled' => ($block['enabled'] ?? true) !== false, 'place' => $at, 'webhook_id' => $hook, 'created_at' => $now];
        }
        foreach ($lists['edges'] as $at => $edge) {
            is_array($edge) && is_scalar($edge['source'] ?? null) && is_scalar($edge['target'] ?? null) || self::bad("Each edge must have 'source' and 'target'");
            isset($blocks[(string) $edge['source']], $blocks[(string) $edge['target']]) || self::bad('Edge references a block not in this graph');
            $edges[] = ['id' => Uuid::v4(), 'workflow_id' => $row['id'], 'source_block_id' => (string) $edge['source'], 'target_block_id' => (string) $edge['target'], 'source_handle' => array_key_exists('sourceHandle', $edge) ? $short($edge['sourceHandle'], 50) : 'output', 'target_handle' => array_key_exists('targetHandle', $edge) ? $short($edge['targetHandle'], 50) : 'input', 'condition' => $short($edge['condition'] ?? null, 255), 'place' => $at, 'created_at' => $now];
        }
        $this->project->db->transaction(function () use ($row, $blocks, $edges, $hooks, $now) {
            // The editor saves by itself. Two savings at once must not mix.
            $this->project->db->one($this->project->sql('select id from {ai.workflows} where id = ? for update'), [$row['id']]) ?? self::bad('Workflow not found', 'WORKFLOW_NOT_FOUND', 404);
            foreach ($hooks === [] ? [] : $this->own->all('ai.workflow_blocks', ['webhook_id' => array_keys($hooks)]) as $other) {
                $other['workflow_id'] === $row['id'] || self::bad('Another workflow has a webhook with this webhook_id. Give this one a new one.');
            }
            $old = array_column($this->own->all('ai.workflow_blocks', ['workflow_id' => $row['id'], 'type' => ['general_api', 'webhook']]), null, 'id');
            $calls = array_column(array_filter($old, fn ($one) => $one['type'] === 'general_api'), 'config');
            $sealed = new Sealed($this->project);
            foreach ($blocks as $id => $block) {
                $before = ($old[$id]['type'] ?? null) === $block['type'] ? $old[$id]['config'] : null;
                $blocks[$id]['config'] = match ($block['type']) {
                    'general_api' => $sealed->close('block', $row['id'], $block['config'], $before, $calls),
                    'webhook' => $sealed->webhook($row['id'], $block['config'], $before),
                    default => $block['config'],
                };
            }
            $this->own->delete('ai.workflow_edges', ['workflow_id' => $row['id']]);
            $this->own->delete('ai.workflow_blocks', ['workflow_id' => $row['id']]);
            foreach ($blocks as $block) {
                $this->own->insert('ai.workflow_blocks', $block);
            }
            foreach ($edges as $edge) {
                $this->own->insert('ai.workflow_edges', $edge);
            }
            $this->project->db->exec($this->project->sql('update {ai.workflows} set version = version + 1, updated_at = ? where id = ?'), [$now, $row['id']]);
        });

        return Reply::json(['ok' => true, 'blocks' => count($blocks), 'edges' => count($edges)]);
    }

    // ------------------------------------------------------------------ switched on

    private function deploy(array $row): Reply
    {
        $starter = $this->own->one('ai.workflow_blocks', ['workflow_id' => $row['id'], 'type' => 'starter']);
        $plan = $starter === null ? null : self::plan(json_decode($starter['config'], true) ?: []);

        return $this->set($row, ['state' => 'deployed', 'webhook_armed_until' => null, 'schedule_config' => $plan === null ? null : Sessions::json($plan), 'schedule_run_count' => 0, 'last_scheduled_at' => null, 'updated_at' => Time::now()], ['ok' => true, 'state' => 'deployed']);
    }

    /** What the starter says about the clock, or null when it says nothing */
    private static function plan(array $config): ?array
    {
        if (! in_array($config['schedule_enabled'] ?? false, [true, 'true', 1], true)) {
            return null;
        }
        $word = fn (string $field, string $usual = '') => is_scalar($config[$field] ?? null) && trim((string) $config[$field]) !== '' ? trim((string) $config[$field]) : $usual;
        $zone = $word('schedule_timezone', 'UTC');
        in_array($zone, \DateTimeZone::listIdentifiers(\DateTimeZone::ALL_WITH_BC), true) || self::bad("There is no time zone \"{$zone}\"");
        $plan = ['enabled' => true, 'type' => $word('schedule_type', 'interval') === 'cron' ? 'cron' : 'interval', 'timezone' => $zone, 'start_at' => $word('schedule_start_at') ?: null, 'end_at' => $word('schedule_end_at') ?: null, 'max_runs' => ctype_digit($word('schedule_max_runs')) ? max(1, (int) $word('schedule_max_runs')) : null, 'interval_seconds' => null, 'cron' => null, 'since' => time()];
        foreach (['start_at' => 'Start At', 'end_at' => 'End At'] as $field => $title) {
            $plan[$field] === null || self::moment($plan[$field], $zone) !== null || self::bad("{$title} is not a date and time");
        }
        if ($plan['type'] === 'cron') {
            $plan['cron'] = $word('schedule_cron', '0 * * * *');
            try {
                CronLine::parse($plan['cron']);
            } catch (SqlError $error) {
                self::bad("The cron expression \"{$plan['cron']}\" cannot be read. Use five fields, as in \"0 9 * * *\".");
            }
        } else {
            $each = $word('schedule_interval_value');
            $plan['interval_seconds'] = max(60, (ctype_digit($each) ? max(1, min(100_000, (int) $each)) : 5) * (['minutes' => 60, 'hours' => 3600, 'days' => 86_400][$word('schedule_interval_unit', 'minutes')] ?? 60));
        }

        return $plan;
    }

    /** @return ?int seconds since 1970 of a time that somebody wrote, on the clock of that zone when it names none */
    private static function moment(string $text, string $zone): ?int
    {
        if (! preg_match('/^\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?)?\s*(Z|[+-]\d\d:?\d\d)?$/iD', $text)) {
            return null;
        }
        try {
            return (new \DateTimeImmutable($text, new \DateTimeZone($zone)))->getTimestamp();
        } catch (\Exception) {
            return null;
        }
    }

    // ------------------------------------------------------------------ run

    private static function given(array $body): array
    {
        $given = $body['variables'] ?? $body['input'] ?? [];
        is_array($given) && ($given === [] || ! array_is_list($given)) || self::bad('variables must be an object');

        return $given;
    }

    private static function patient(): void
    {
        ignore_user_abort(true);
        function_exists('set_time_limit') && @set_time_limit(0);
        @ini_set('zlib.output_compression', '0');
    }

    private function go(array $row, array $given, int $seconds, ?\Closure $send = null): array
    {
        self::patient();
        ['blocks' => $blocks, 'edges' => $edges] = $this->graph($row['id']);

        return (new Run($this->project, $this->settings))->go($row, $blocks, $edges, $given, $seconds, $send);
    }

    private static function failure(array $done): array
    {
        return ['error' => $done['error'], 'error_code' => $done['timeout'] ? 'EXECUTION_TIMEOUT' : 'EXECUTION_FAILED', 'execution_id' => $done['execution_id']];
    }

    private function execute(array $row, array $body): Reply
    {
        $done = $this->go($row, self::given($body), self::SECONDS);
        if ($done['status'] === 'failed') {
            return Reply::json(self::failure($done) + ['status' => 'failed', 'output' => $done['output'], 'block_outputs' => $done['block_outputs'], 'block_logs' => $done['block_logs']], $done['timeout'] ? 504 : 500);
        }

        return Reply::json(array_diff_key($done, ['error' => 1, 'timeout' => 1]));
    }

    private function stream(array $row, array $body): Reply
    {
        $given = self::given($body);

        return new Reply(200, function () use ($row, $given) {
            self::patient();
            while (ob_get_level() > 0 && @ob_end_flush());
            $say = function (?array $event) {
                echo $event === null ? ": keepalive\n\n" : 'data: '.Sessions::json($event)."\n\n";
                @flush();
            };
            $done = $this->go($row, $given, self::PATIENT, $say);
            $done['status'] === 'failed' && $say(['type' => 'error'] + self::failure($done));
            $done['timeout'] || $say(['type' => 'done', 'execution_id' => $done['execution_id'], 'status' => $done['status'], 'output' => $done['output']]);
        }, ['content-type' => 'text/event-stream; charset=utf-8', 'cache-control' => 'no-cache, no-transform', 'x-accel-buffering' => 'no']);
    }

    // ------------------------------------------------------------------ from outside

    /** Somebody else's server says that something happened. It shows the secret of the webhook, and no key of the project. */
    public function webhook(string $id, Request $request): Reply
    {
        $id = Uuid::normal(rawurldecode($id)) ?? self::bad('Invalid webhook ID');
        $block = $this->own->one('ai.workflow_blocks', ['webhook_id' => $id, 'type' => 'webhook']) ?? self::bad('Webhook not found', 'WORKFLOW_NOT_FOUND', 404);
        $secret = (new Sealed($this->project))->secret($block['workflow_id'], $id, json_decode($block['config'], true)['webhook_secret'] ?? '');
        $sent = preg_match('/^bearer\s(.*)$/iDs', $request->header('authorization'), $m) ? trim($m[1]) : (string) $request->param('token', '');
        if (! is_string($secret) || $secret === '' || ! hash_equals($secret, $sent)) {
            throw new Refused(401, ['error' => 'Unauthorized']);
        }
        $deep = $request->header(Blocks::DEEP);
        Blocks::$depth = ctype_digit($deep) ? (int) $deep : 0;
        if (Blocks::$depth > Blocks::DEEPEST) {
            throw new Refused(508, ['error' => 'Workflows call each other in a circle']);
        }
        $row = $this->find($block['workflow_id']);
        if ($row['state'] !== 'deployed') {
            // One call for each time it is armed, also when two come at once
            $taken = $this->project->db->exec($this->project->sql('update {ai.workflows} set webhook_armed_until = null where id = ? and webhook_armed_until >= ?'), [$row['id'], Time::now()]);
            $taken === 1 || throw new Refused(403, ['error' => 'Webhook is not active']);
        }
        $done = $this->go($row, self::payload($request), self::SECONDS);
        if ($done['status'] === 'failed') {
            // Whoever calls is not told what went on inside. The list of runs says it.
            return Reply::json(['error' => $done['timeout'] ? $done['error'] : 'Workflow execution failed'] + self::failure($done), $done['timeout'] ? 504 : 500);
        }

        return Reply::json(['execution_id' => $done['execution_id'], 'status' => 'completed', 'output' => $done['output']]);
    }

    private static function payload(Request $request): array
    {
        $text = $request->body();
        if ($text === '') {
            return [];
        }
        if (str_contains(strtolower($request->header('content-type')), 'x-www-form-urlencoded')) {
            parse_str($text, $form);

            return $form;
        }
        $value = json_decode($text, true, 200, JSON_BIGINT_AS_STRING);

        return is_array($value) && ($value === [] || ! array_is_list($value)) ? $value : ($value === null ? [] : ['body' => $value]);
    }

    // ------------------------------------------------------------------ by the clock

    /** Runs what is due, for about so many seconds */
    public function tick(int $seconds): void
    {
        $until = microtime(true) + $seconds;
        foreach ($this->project->db->all($this->project->sql("select * from {ai.workflows} where state = 'deployed' and schedule_config is not null order by last_scheduled_at, id")) as $row) {
            if (microtime(true) >= $until) {
                return;
            }
            $plan = json_decode($row['schedule_config'], true) ?: [];
            if (! self::due($plan, (int) $row['schedule_run_count'], Time::unix($row['last_scheduled_at']), time())) {
                continue;
            }
            // Two cron runs may overlap. The one that changes the count has it.
            $taken = $this->project->db->exec($this->project->sql("update {ai.workflows} set last_scheduled_at = ?, schedule_run_count = schedule_run_count + 1 where id = ? and state = 'deployed' and schedule_run_count = ?"), [Time::now(), $row['id'], $row['schedule_run_count']]);
            if ($taken === 1) {
                try {
                    $this->go($row, ['_trigger' => 'schedule'], self::PATIENT);
                } catch (\Throwable $error) {
                    $this->project->host?->log('ai', 'error', "The workflow {$row['id']} could not be run by the clock: {$error->getMessage()}", ['at' => basename($error->getFile()).':'.$error->getLine()]);
                }
            }
        }
    }

    public static function due(array $plan, int $ran, ?int $last, int $now): bool
    {
        $zone = is_string($plan['timezone'] ?? null) ? $plan['timezone'] : 'UTC';
        $start = isset($plan['start_at']) ? self::moment($plan['start_at'], $zone) : null;
        $end = isset($plan['end_at']) ? self::moment($plan['end_at'], $zone) : null;
        if (($plan['enabled'] ?? false) !== true || (isset($plan['max_runs']) && $ran >= $plan['max_runs']) || ($start !== null && $now < $start) || ($end !== null && $now > $end)) {
            return false;
        }
        if (($plan['type'] ?? '') === 'cron') {
            try {
                return CronLine::due((string) ($plan['cron'] ?? ''), max($last ?? 0, (int) ($plan['since'] ?? $now), ($start ?? 60) - 60), $now, $zone);
            } catch (\Throwable) {
                return false;
            }
        }

        // The cron of a host is seldom to the second
        return $last === null || $now - $last >= max(60, (int) ($plan['interval_seconds'] ?? 300)) - 20;
    }

    // ------------------------------------------------------------------ what has run

    /** Runs that a restart or a time limit of the host ended without a word */
    public function settle(): void
    {
        (new Sessions($this->project))->settle();
        $gone = $this->project->db->column($this->project->sql("select e.id from {ai.workflow_executions} e where e.status = 'running' and e.alive_at < ? and not exists (select 1 from {ai.agent_runs} r where r.parent_workflow_execution_id = e.id and r.status = 'running')"), [Time::in(-self::GONE)]);
        $gone === [] || $this->own->update('ai.workflow_executions', ['id' => $gone, 'status' => 'running'], ['status' => 'failed', 'completed_at' => Time::now(), 'error' => 'The server stopped this run before it was done. Your hosting may limit how long a page may take.']);
    }

    private function executions(array $row, Request $request): Reply
    {
        $this->settle();
        $limit = Sessions::number($request, 'limit', 20, 1, 100);
        $offset = Sessions::number($request, 'offset', 0, 0, PHP_INT_MAX);
        $rows = $this->project->db->all($this->project->sql("select id, status, input, output, error, started_at, completed_at, created_at from {ai.workflow_executions} where workflow_id = ? order by created_at desc, id limit {$limit} offset {$offset}"), [$row['id']]);

        return Reply::json(['executions' => array_map(fn ($one) => ['id' => $one['id'], 'status' => $one['status'], 'input' => Sessions::value($one['input'], null), 'output' => Sessions::value($one['output'], null), 'error' => $one['error'], 'started_at' => Time::json($one['started_at']), 'completed_at' => Time::json($one['completed_at']), 'created_at' => Time::json($one['created_at'])], $rows)]);
    }

    private function logs(array $row, string $id): Reply
    {
        $id = Uuid::normal(rawurldecode($id));
        if ($id === null || $this->own->one('ai.workflow_executions', ['id' => $id, 'workflow_id' => $row['id']]) === null) {
            throw new Refused(404, ['error' => 'Execution not found']);
        }

        return Reply::json(['block_logs' => array_map(fn ($log) => [
            'block_id' => (string) $log['block_id'], 'block_type' => $log['block_type'], 'block_name' => $log['block_name'], 'status' => $log['status'], 'duration_ms' => $log['duration_ms'] === null ? null : (float) $log['duration_ms'], 'input' => Sessions::value($log['input'], null), 'output' => Sessions::value($log['output'], null),
            'error' => $log['error'], 'config_snapshot' => Sessions::value($log['config_snapshot'], new \stdClass), 'execution_order' => (int) $log['execution_order'], 'agent_run_id' => $log['agent_run_id'],
        ], $this->own->all('ai.workflow_block_logs', ['execution_id' => $id], 'execution_order'))]);
    }
}
