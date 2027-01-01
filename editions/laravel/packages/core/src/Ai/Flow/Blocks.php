<?php

namespace Socket\Core\Ai\Flow;

use Socket\Core\Ai\Agents;
use Socket\Core\Ai\Api;
use Socket\Core\Ai\Database;
use Socket\Core\Ai\Keys;
use Socket\Core\Ai\Runner;
use Socket\Core\Ai\Sealed;
use Socket\Core\Ai\Sessions;
use Socket\Core\Ai\Settings;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Functions\Runner as Functions;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Server;
use Socket\Core\Support\Net;
use Socket\Core\Support\Outside;

/** What each kind of block does */
final class Blocks
{
    public const KINDS = ['starter', 'webhook', 'response', 'condition', 'split', 'agent', 'code', 'platform_api', 'general_api'];

    /** Other names for the same */
    public const ALSO = ['function' => 'code', 'api_call' => 'general_api'];

    /** Tells the project's own webhooks how many workflows have called each other to get there */
    public const DEEP = 'x-socket-workflow-depth';

    public const DEEPEST = 5;

    /** How deep this request is already */
    public static int $depth = 0;

    public function __construct(private Project $project, private Settings $settings, private Keys $keys, private Outputs $outputs, private string $execution, private string $workflow = '') {}

    /**
     * @param  list<string>  $before  the blocks that led here
     * @param  \Closure(string):void  $piece  takes the words of a model as they come
     * @return array<string,mixed>
     */
    public function run(array $block, array $before, array $given, float $until, \Closure $piece): array
    {
        $config = $block['config'];

        return match ($block['type']) {
            'starter' => ['output' => (object) $this->started($config, $given)],
            'webhook' => ['output' => (object) $given],
            'response' => $this->response($config, $before),
            'condition' => $this->condition($config),
            'split' => ['output' => $this->is($config, 'input') ? $this->field($config, 'input') : $this->said($before)],
            'agent' => $this->agent($config, $before, $until, $piece),
            'code' => $this->code($config, $before, $until),
            'platform_api' => $this->platform($config),
            'general_api' => $this->call($config, $until),
            default => throw new Failed("This edition cannot run blocks of the kind \"{$block['type']}\""),
        };
    }

    // ------------------------------------------------------------------ what stands in the fields

    private function mapped(array $config, string $field): array
    {
        return array_values(array_filter(is_array($config['_inputMappings'] ?? null) ? $config['_inputMappings'] : [], fn ($one) => is_array($one) && ($one['targetField'] ?? null) === $field && is_string($one['sourceId'] ?? null)));
    }

    private function is(array $config, string $field): bool
    {
        return ! in_array($config[$field] ?? null, [null, '', []], true) || $this->mapped($config, $field) !== [];
    }

    /** A field with its references replaced, and what the editor connected to it */
    private function field(array $config, string $field): mixed
    {
        $value = $config[$field] ?? null;
        $value = is_string($value) ? $this->outputs->fill($value) : ($value === null ? null : $this->outputs->deep($value));
        $parts = $value === null || $value === '' ? [] : [$value];
        foreach ($this->mapped($config, $field) as $one) {
            $path = explode('.', is_string($one['outputField'] ?? null) && $one['outputField'] !== '' ? $one['outputField'] : 'output');
            $said = $this->outputs->all[$one['sourceId']] ?? null;
            if ($said === null) {
                continue;
            }
            [$found, $what] = Outputs::into($said, $path);
            // The variables of a starter are named without the "output" before them
            $found || [$found, $what] = Outputs::into($said, ['output', ...$path]);
            $found && $parts[] = $what;
        }

        return match (count($parts)) {
            0 => $value,
            1 => $parts[0],
            default => implode("\n\n", array_map(Outputs::text(...), $parts)),
        };
    }

    private function word(array $config, string $field, string $usual = ''): string
    {
        $text = trim(Outputs::text($this->field($config, $field)));

        return $text === '' ? $usual : $text;
    }

    /** A whole number, or null when nothing stands there */
    private function count(array $config, string $field, int $least, int $most): ?int
    {
        $text = $this->word($config, $field);
        if ($text === '') {
            return null;
        }
        is_numeric($text) || throw new Failed("\"{$field}\" must be a number, and is \"".mb_strcut($text, 0, 60).'"');

        return (int) max($least, min($most, (float) $text));
    }

    /** A field that holds JSON */
    private function object(array $config, string $field, string $title): mixed
    {
        $value = $config[$field] ?? null;
        if (is_string($value)) {
            [$good, $value] = $this->outputs->json($value);
            $good || throw new Failed("{$title} is not JSON");
        } elseif ($value !== null) {
            $value = $this->outputs->deep(json_decode(Sessions::json($value)));
        }
        foreach ($this->mapped($config, $field) as $one) {
            $value ??= $this->field(['_inputMappings' => [$one]], $field);
        }

        return $value;
    }

    /** @return array<string,string> a table of the editor, or an object, as names and values */
    private function table(array $config, string $field): array
    {
        $rows = $config[$field] ?? [];
        $rows = is_string($rows) ? json_decode($rows, true) : $rows;
        $made = [];
        foreach (is_array($rows) ? $rows : [] as $name => $row) {
            if (is_array($row) && is_array($row['cells'] ?? null)) {
                [$name, $row] = [$row['cells']['Key'] ?? '', $row['cells']['Value'] ?? ''];
            } elseif (is_array($row) && isset($row['key'])) {
                [$name, $row] = [$row['key'], $row['value'] ?? ''];
            }
            $name = trim(Outputs::text($this->outputs->fill(Outputs::text($name))));
            $name === '' || $made[$name] = Outputs::text(is_string($row) ? $this->outputs->fill($row) : $row);
        }

        return $made;
    }

    /** What the blocks before handed on */
    private function said(array $before): mixed
    {
        $said = [];
        foreach ($before as $id) {
            $said[$id] = Outputs::main($this->outputs->all[$id]);
        }

        return count($said) === 1 ? reset($said) : ($said === [] ? null : (object) $said);
    }

    // ------------------------------------------------------------------ beginning, end and ways

    private function started(array $config, array $given): array
    {
        $input = is_string($config['input'] ?? null) ? json_decode($config['input'], true) : $config['input'] ?? [];

        return $given + (is_array($input) ? $input : []);
    }

    private function response(array $config, array $before): array
    {
        $said = ['output' => $this->is($config, 'output') ? $this->field($config, 'output') : $this->said($before)];
        $status = $this->word($config, 'status', '200');

        return $said + ['status' => ctype_digit($status) ? (int) $status : 200] + (($headers = $this->table($config, 'headers')) === [] ? [] : ['headers' => $headers]);
    }

    private function condition(array $config): array
    {
        $ways = is_array($config['branches'] ?? null) ? array_values($config['branches']) : [['expression' => $config['expression'] ?? '']];
        foreach ($ways as $at => $way) {
            $text = is_array($way) ? $way['expression'] ?? '' : $way;
            try {
                if (is_string($text) && Test::holds($text, $this->outputs)) {
                    return ['route' => $at === 0 ? 'if' : "elif_{$at}"];
                }
            } catch (Failed $failed) {
                throw new Failed(($at === 0 ? 'If' : "Else if {$at}").": {$failed->getMessage()}");
            }
        }

        return ['route' => 'else'];
    }

    // ------------------------------------------------------------------ a model

    private function agent(array $config, array $before, float $until, \Closure $piece): array
    {
        $message = null;
        foreach (['input', 'message'] as $field) {
            $message ??= $this->is($config, $field) ? $this->field($config, $field) : null;
        }
        if ($message === null) {
            $message = $this->said($before);
            $only = is_object($message) ? (array) $message : [];
            // The one thing that a starter was given is the question
            $message = count($only) === 1 ? reset($only) : $message;
        }
        $message = Outputs::text($message);
        trim($message) !== '' || throw new Failed('There is nothing to say to the agent. Its input is empty.');
        $body = ['message' => $message, 'timeout_seconds' => max(1, (int) ceil($until - microtime(true)))];
        $own = new Own($this->project);
        if (is_string($config['agent_id'] ?? null) && $config['agent_id'] !== '') {
            $agent = (new Agents($this->project, $this->settings))->find($config['agent_id']);
            $bases = array_map(fn ($row) => ['id' => $row['knowledge_base_id']], $own->all('ai.agent_knowledge_bases', ['agent_id' => $agent['id']]));
        } else {
            $agent = ['id' => null, 'name' => 'A block of a workflow', 'model' => $this->word($config, 'model') ?: null, 'system_prompt' => Outputs::text($this->field($config, 'system_prompt')), 'settings' => '{}'];
            $heat = $this->word($config, 'temperature');
            $body += array_filter(['temperature' => is_numeric($heat) ? max(0, min(2, $heat + 0)) : null, 'max_tokens' => $this->count($config, 'max_tokens', 1, 1_000_000)], fn ($one) => $one !== null);
            $bases = array_map(fn ($one) => is_string($one) ? ['id' => $one] : (is_array($one) ? array_intersect_key($one, array_flip(['id', 'top_k', 'retrieval_method', 'similarity_threshold', 'filter_metadata', 'source_ids', 'max_context_tokens'])) : []), is_array($config['knowledge_bases'] ?? null) ? $config['knowledge_bases'] : []);
        }
        $bases === [] || $body['knowledge_bases'] = array_slice($bases, 0, 20);
        $runner = new Runner($this->project, $this->settings, $this->keys);
        $alive = Net::$meanwhile;
        $done = $runner->run($runner->prepare($agent, $body, false, ['workflow' => $this->execution]), function (?array $event) use ($piece, $alive) {
            if ($event === null) {
                $alive !== null && $alive();
            } elseif ($event['type'] === 'content_delta') {
                $piece($event['delta']);
            }
        });
        $said = ['output' => $done['content'], 'content' => $done['content'], 'model' => $done['model'], 'usage' => $done['usage'], '_run' => $done['id']] + (isset($done['warnings']) ? ['warnings' => $done['warnings']] : []);
        if ($done['status'] === 'failed') {
            throw new Failed((string) $done['error'], ['output' => null] + $said);
        }

        return $said;
    }

    // ------------------------------------------------------------------ code

    /** A name that can stand in a program, or null */
    private static function name(string $text): ?string
    {
        $name = (string) preg_replace('/[^A-Za-z0-9_]+/', '_', $text);
        $name = preg_match('/^\d/', $name) ? "_{$name}" : $name;

        return $name === '' || in_array($name, ['input_data', 'output', 'arguments', 'await', 'async', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield'], true) ? null : $name;
    }

    private function code(array $config, array $before, float $until): array
    {
        $code = $config['code'] ?? '';
        is_string($code) && trim($code) !== '' || throw new Failed('This block has no code yet');
        $language = strtolower(is_string($config['language'] ?? null) && $config['language'] !== '' ? $config['language'] : 'python');
        if (! in_array($language, ['javascript', 'typescript', 'js', 'ts'], true)) {
            throw new Failed('This edition of Socket runs JavaScript and TypeScript in this block. A shared host has no safe place for Python: write the code again in JavaScript, or run this workflow on the full edition.');
        }
        if (Functions::deno($this->project) === null) {
            throw new Failed('This host has no Deno, which this block needs. Write a function in PHP under Edge Functions instead, and call it with a General API block.');
        }
        $input = $names = [];
        foreach ($this->outputs->names as $name => $id) {
            if (! isset($this->outputs->all[$id])) {
                continue;
            }
            foreach (array_unique(array_filter([(string) $name, self::name((string) $name)])) as $one) {
                $input[$one] ??= $this->outputs->all[$id];
            }
            ($word = self::name((string) $name)) !== null && $names[$word] = true;
        }
        // An import may only stand at the top of a file
        $top = [];
        $code = (string) preg_replace_callback('/^[ \t]*import\s(?:[^"\'`;]*?\sfrom\s*)?["\'][^"\'\r\n]+["\'][ \t]*;?[ \t]*$/m', function ($m) use (&$top) {
            $top[] = trim($m[0]);

            return '';
        }, $code);
        $source = implode("\n", $top)."\nDeno.serve(async (__request) => {\nconst input_data = await __request.json()\nconst variables = input_data.variables\n"
            .implode('', array_map(fn ($name) => $name === 'variables' ? '' : "const {$name} = input_data[\"{$name}\"]\n", array_keys($names)))
            ."let output\nconst __returned = await (async () => {\n{$code}\n})()\nreturn Response.json({ output: (__returned === undefined ? output : __returned) ?? null })\n})\n";
        $seconds = (int) min(max(1, $until - microtime(true)), $this->count($config, 'timeout', 1, 300) ?? 60);
        $done = (new Functions($this->project))->piece($source, Sessions::json((object) ($input + ['variables' => (object) $this->outputs->variables])), $seconds);
        $logs = $done['logs'] === [] ? [] : ['logs' => $done['logs']];
        $said = json_decode($done['body'], true);
        if ($done['status'] !== 200 || ! is_array($said) || ! array_key_exists('output', $said)) {
            $why = array_values(array_filter($done['logs'], fn ($line) => preg_match('/error|took too long/i', $line)))[0] ?? $done['logs'][0] ?? 'The code ended without an answer';
            throw new Failed(mb_strcut(preg_replace('#file://\S*/cache/piece-[0-9a-f]+/#', '', $why), 0, 1000), $logs);
        }

        return ['output' => json_decode($done['body'])->output] + $logs;
    }

    // ------------------------------------------------------------------ requests

    private function call(array $config, float $until): array
    {
        $url = $this->word($config, 'url');
        $url !== '' || throw new Failed('This block has no address yet');
        try {
            // Before anything is filled in, so that nothing from outside is taken for something sealed
            $config = (new Sealed($this->project))->needed('block', $this->workflow, $config);
        } catch (\RuntimeException $error) {
            throw new Failed($error->getMessage());
        }
        $method = strtoupper($this->word($config, 'method', 'GET'));
        in_array($method, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], true) || throw new Failed("\"{$method}\" is not a method that this block knows");
        $query = $this->table($config, 'params');
        if ($query !== []) {
            [$url, $rest] = explode('#', $url, 2) + ['', null];
            $url .= (str_contains($url, '?') ? '&' : '?').http_build_query($query, '', '&', PHP_QUERY_RFC3986).($rest === null ? '' : "#{$rest}");
        }
        $headers = [];
        foreach ($this->table($config, 'headers') as $name => $value) {
            preg_match('/^[A-Za-z0-9!#$%&\'*+.^_`|~-]+$/D', (string) $name) && ! preg_match('/[\x00-\x08\x0a-\x1f\x7f]/', $value) || throw new Failed("The header \"{$name}\" cannot be sent");
            in_array(strtolower((string) $name), ['host', 'content-length', 'transfer-encoding', 'connection', self::DEEP], true) || $headers[(string) $name] = $value;
        }
        $body = null;
        $had = array_change_key_case($headers);
        if (! in_array($method, ['GET', 'HEAD'], true) && $this->is($config, 'body')) {
            $text = $config['body'] ?? null;
            [$json, $value] = is_string($text) && trim($text) !== '' ? $this->outputs->json($text) : [true, $this->object($config, 'body', 'The body')];
            $form = str_contains(strtolower($had['content-type'] ?? ''), 'x-www-form-urlencoded');
            // Something else than JSON goes out as it is written
            if (! $json) {
                $value = Outputs::text($this->outputs->fill($text));
            } elseif ($form && (is_array($value) || is_object($value))) {
                $value = http_build_query((array) $value);
            } elseif (! is_string($value) || str_starts_with(ltrim((string) $text), '"')) {
                $value = Sessions::json($value);
            }
            $body = $value;
            isset($had['content-type']) || $headers['Content-Type'] = json_validate($body) ? 'application/json' : 'text/plain; charset=utf-8';
        }
        isset($had['accept']) || $headers['Accept'] = 'application/json, */*;q=0.8';
        isset($had['user-agent']) || $headers['User-Agent'] = 'Socket';
        $home = $this->project->url();
        if (str_starts_with($url, "{$home}/")) {
            $headers[self::DEEP] = (string) (self::$depth + 1);
        }
        $time = (int) min(max(1, ($until - microtime(true)) * 1000), $this->count($config, 'timeout', 100, 300_000) ?? 30_000);
        $answer = Outside::request($method, $url, $headers, $body, $time, 5_000_000, $home);
        if ($answer['status'] === 0) {
            throw new Failed((string) ($answer['error'] ?: 'The address did not answer'), ['status' => 0]);
        }
        $value = json_decode($answer['body'], false, 200, JSON_BIGINT_AS_STRING);
        $said = ['output' => json_last_error() === JSON_ERROR_NONE ? $value : mb_scrub($answer['body']), 'status' => $answer['status']];
        if ($answer['status'] >= 400) {
            throw new Failed("The address answered {$answer['status']}".(($text = trim(mb_strcut(is_string($said['output']) ? $said['output'] : Sessions::json($said['output']), 0, 300))) === '' ? '' : ": {$text}"), $said);
        }

        return $said;
    }

    // ------------------------------------------------------------------ the project itself

    private const OPERATIONS = ['agents' => 'agents_operation', 'knowledge_bases' => 'kb_operation', 'sources' => 'sources_operation', 'sessions' => 'sessions_operation', 'context_handlers' => 'ch_operation', 'database' => 'db_operation'];

    private function platform(array $config): array
    {
        $what = $this->word($config, 'resource');
        $field = self::OPERATIONS[$what] ?? throw new Failed($what === '' ? 'Choose what this block works with' : "This block does not know \"{$what}\"");
        $do = $this->word($config, $field) ?: $this->word($config, 'operation');
        $do !== '' || throw new Failed('Choose what this block does');
        if ($what === 'database') {
            return $this->rows($config, $do);
        }
        $raw = in_array($config['use_raw_json'] ?? false, [true, 'true', 1], true) && $what !== 'sources' && $what !== 'sessions';
        $id = $this->word($config, 'resource_id');
        in_array($do, ['list', 'create'], true) || $id !== '' || throw new Failed('This block needs the ID of what it works with');
        $id = rawurlencode($id);
        $list = array_filter(match ($what) {
            'agents' => ['limit' => $this->word($config, 'agents_list_limit'), 'offset' => $this->word($config, 'agents_list_offset')],
            'knowledge_bases' => ['limit' => $this->word($config, 'kb_list_limit'), 'offset' => $this->word($config, 'kb_list_offset')],
            'sources' => ['limit' => $this->word($config, 'sources_list_limit'), 'offset' => $this->word($config, 'sources_list_offset'), 'status' => $this->word($config, 'sources_list_status')],
            'sessions' => ['limit' => $this->word($config, 'sessions_messages_limit')],
            'context_handlers' => ['limit' => $this->word($config, 'ch_list_limit'), 'offset' => $this->word($config, 'ch_list_offset')],
        }, fn ($one) => $one !== '' && $one !== 'all');
        $some = fn (array $fields) => array_filter($fields, fn ($one) => $one !== null && $one !== '' && $one !== []);
        $bases = fn (string $field) => is_array($config[$field] ?? null) ? array_values($config[$field]) : [];
        $fields = fn () => match ("{$what} {$do}") {
            'agents create', 'agents update' => $some(['name' => $this->word($config, 'agents_cu_name'), 'model' => $this->word($config, 'agents_cu_model'), 'system_prompt' => Outputs::text($this->field($config, 'agents_cu_system_prompt')), 'settings' => $this->object($config, 'agents_cu_settings', 'Settings')]),
            'agents run' => $some(['message' => Outputs::text($this->field($config, 'agents_run_message')), 'session_id' => $this->word($config, 'agents_run_session_id'), 'knowledge_bases' => $bases('agents_run_kb'), 'context_handler_id' => $this->word($config, 'agents_run_context_handler_id'), 'max_context_tokens' => $this->count($config, 'agents_run_max_context_tokens', 0, 2_000_000)]),
            'knowledge_bases create', 'knowledge_bases update' => $some(['name' => $this->word($config, 'kb_cu_name'), 'description' => Outputs::text($this->field($config, 'kb_cu_description')), 'indexing_config' => $this->object($config, 'kb_cu_indexing_config', 'Indexing Config'), 'retrieval_config' => $this->object($config, 'kb_cu_retrieval_config', 'Retrieval Config')]),
            'knowledge_bases search' => $some(['query' => Outputs::text($this->field($config, 'kb_search_query')), 'top_k' => $this->count($config, 'kb_search_top_k', 1, 100), 'retrieval_method' => $this->word($config, 'kb_search_retrieval_method'), 'similarity_threshold' => ($least = $this->word($config, 'kb_search_similarity_threshold')) !== '' && is_numeric($least) && $least > 0 ? (float) $least : null, 'filter_metadata' => $this->object($config, 'kb_search_filter_metadata', 'Filter Metadata')]),
            'context_handlers create' => $some(['query' => Outputs::text($this->field($config, 'ch_create_query')), 'knowledge_bases' => $bases('ch_create_kb'), 'max_context_tokens' => $this->count($config, 'ch_create_max_context_tokens', 0, 2_000_000)]),
        };
        $root = '/'.strtr($what, '_', '-');
        [$method, $path, $body] = match ($do) {
            'list' => $what === 'sessions' ? throw new Failed('Conversations cannot be listed here') : ['GET', $root, false],
            'get' => ['GET', "{$root}/{$id}", false],
            'list_messages' => ['GET', "{$root}/{$id}/messages", false],
            'delete' => $what === 'context_handlers' ? throw new Failed('This block does not know "delete" here') : ['DELETE', "{$root}/{$id}", false],
            'create' => in_array($what, ['sources', 'sessions'], true) ? throw new Failed('This block does not know "create" here') : ['POST', $root, true],
            'update' => in_array($what, ['agents', 'knowledge_bases'], true) ? ['PATCH', "{$root}/{$id}", true] : throw new Failed('This block does not know "update" here'),
            'run' => $what === 'agents' ? ['POST', "{$root}/{$id}/run", true] : throw new Failed('This block does not know "run" here'),
            'search' => $what === 'knowledge_bases' ? ['POST', "{$root}/{$id}/search", true] : throw new Failed('This block does not know "search" here'),
            default => throw new Failed("This block does not know \"{$do}\" here"),
        };
        if ($body) {
            $body = $raw ? $this->object($config, 'body', 'Parameters') ?? new \stdClass : (object) $fields();
            is_object($body) || throw new Failed('Parameters must be a JSON object');
        }
        $query = in_array($do, ['list', 'list_messages'], true) ? http_build_query($list) : '';

        return $this->inside((new Api($this->project))->handle(new Request($method, $path, $query, ['content-type' => 'application/json'], $body === false ? '' : Sessions::json($body)), true));
    }

    private function inside(\Socket\Core\Http\Reply $reply): array
    {
        $text = $reply->text();
        $value = $text === '' ? null : json_decode($text, false, 200, JSON_BIGINT_AS_STRING) ?? $text;
        $said = ['output' => $value ?? ($reply->status < 300 ? (object) ['success' => true] : null), 'status' => $reply->status];
        if ($reply->status >= 400) {
            $why = $value->error ?? $value->message ?? $value ?? 'It was refused';
            throw new Failed(Outputs::text(is_object($why) ? $why->message ?? $why : $why), $said);
        }

        return $said;
    }

    /** Rows of the app's tables, through the Data API and with the rights of the service key */
    private function rows(array $config, string $do): array
    {
        $schema = $this->word($config, 'db_schema', 'public');
        if ($do === 'list_tables') {
            return $this->inside((new Api($this->project))->handle(new Request('GET', '/database/tables', http_build_query(['schema' => $schema])), true));
        }
        $name = $this->word($config, 'db_table');
        $name !== '' || throw new Failed('This block needs the name of a table');
        $table = Database::closed($schema) ? null : $this->project->catalog()->find($schema, $name);
        $table !== null || throw new Failed("There is no table \"{$schema}.{$name}\"");
        $query = [];
        if (in_array($do, ['get', 'update', 'delete'], true)) {
            $row = Outputs::text($this->field($config, 'db_row_id'));
            $row !== '' || throw new Failed('This block needs the ID of a row');
            count($table['pk'] ?? []) === 1 || throw new Failed("The rows of \"{$name}\" cannot be found by one ID: the table needs a primary key of one column");
            $query[$table['pk'][0]] = "eq.{$row}";
        }
        [$method, $body] = match ($do) {
            'list' => ['GET', null],
            'get' => ['GET', null],
            'delete' => ['DELETE', null],
            'create' => ['POST', true],
            'update' => ['PATCH', true],
            default => throw new Failed("This block does not know \"{$do}\" here"),
        };
        if ($body) {
            $body = $this->object($config, in_array($config['use_raw_json'] ?? false, [true, 'true', 1], true) ? 'body' : 'db_body', 'The row');
            is_object($body) || ($do === 'create' && is_array($body)) || throw new Failed('The row must be a JSON object');
            (array) $body !== [] || $do === 'create' || throw new Failed('There is nothing to change');
        }
        if ($do === 'list') {
            $query += ['limit' => $this->count($config, 'db_list_limit', 1, 1000) ?? 100, 'offset' => $this->count($config, 'db_list_offset', 0, PHP_INT_MAX) ?? 0];
        }
        $key = $this->project->config['service_key'];
        $said = $this->inside((new Server($this->project))->handle(new Request($method, '/rest/v1/'.rawurlencode($name), http_build_query($query, '', '&', PHP_QUERY_RFC3986), [
            'apikey' => $key, 'authorization' => "Bearer {$key}", 'content-type' => 'application/json', 'accept-profile' => $schema, 'content-profile' => $schema, 'prefer' => 'return=representation',
        ], $body === null ? '' : Sessions::json($body))));
        if ($do === 'list') {
            return $said;
        }
        $rows = is_array($said['output']) ? $said['output'] : [];
        if ($rows === [] && $do !== 'create') {
            throw new Failed("There is no row with this ID in \"{$name}\"", ['status' => 404]);
        }

        return ['output' => count($rows) === 1 ? $rows[0] : $rows] + $said;
    }
}
