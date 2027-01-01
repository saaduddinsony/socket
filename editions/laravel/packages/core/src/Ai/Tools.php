<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Project;

/** Everything one agent may do: Socket's own tools, the owner's, and those of MCP servers */
final class Tools
{
    /** @var array<string,array{description:string,input_schema:array,forced:array,rules:list<array>,run:\Closure(array):string}> */
    private array $tools = [];

    private Own $own;

    /** @var list<array{tool:string,why:string}> what the agent was given and cannot use now, for the run to say */
    public array $missing = [];

    /** @var list<array{id:string,items:list<array>}> each look into the knowledge bases, with what it found */
    public array $looks = [];

    /** The call that is under way, which citations remember */
    private ?string $call = null;

    public function __construct(private Project $project, private Settings $settings, private Keys $keys, private ?Citations $cites = null)
    {
        $this->own = new Own($project);
    }

    /** @return array<string,array{name:string,description:string,input_schema:array}> Socket's own tools */
    public static function own(): array
    {
        $tools = json_decode(json_encode(array_column(Settings::resource()['tools'], null, 'name')), true);
        // Pictures on a page are not looked at here
        unset($tools['web_scrape']['input_schema']['properties']['include_images']);
        $tools['web_scrape']['description'] = preg_replace('/ Set include_images=true.*$/s', '', $tools['web_scrape']['description']);

        return $tools;
    }

    /**
     * @param  list<array>  $bases  knowledge bases for this run only
     * @param  array<string,string>  $keys  that came with the run
     */
    public function load(string $agent, array $bases = [], array $keys = []): self
    {
        foreach ($this->own->all('ai.agent_tools', ['agent_id' => $agent], 'created_at, id') as $row) {
            $this->one($row);
        }
        $this->knowledge($agent, $bases, $keys);
        foreach ($this->own->all('ai.agent_mcp_servers', ['agent_id' => $agent, 'enabled' => $this->project->db->mysql ? 1 : 'true'], 'created_at, id') as $row) {
            $this->server($row);
        }

        return $this;
    }

    /** A tool that is not in any list: another agent, for the supervisor of a team @param \Closure(array):string $run */
    public function give(string $name, string $description, array $schema, \Closure $run): string
    {
        $name = $free = self::name($name);
        for ($at = 2; isset($this->tools[$free]); $at++) {
            $free = substr($name, 0, 60)."_{$at}";
        }
        $this->add($free, $description, $schema, [], [], $run);

        return $free;
    }

    /** One of Socket's own tools or of the owner's, as a row of ai.agent_tools has it */
    public function one(array $row): void
    {
        $given = json_decode($row['config_override'] ?? '{}', true) ?: [];
        $rules = is_array($given['rules'] ?? null) ? array_values($given['rules']) : [];
        $row['tool_type'] === 'custom' ? $this->custom($row, $given, $rules) : $this->builtin($row['tool_name'], $given, $rules);
    }

    private function add(string $name, string $description, array $schema, array $given, array $rules, \Closure $run): void
    {
        $forced = array_intersect_key($given, (array) ($schema['properties'] ?? []));
        // What the owner settled is not asked of the model, which would only see keys in it
        $schema['properties'] = array_diff_key((array) ($schema['properties'] ?? []), $forced);
        if (isset($schema['required'])) {
            $schema['required'] = array_values(array_diff((array) $schema['required'], array_keys($forced)));
        }
        $this->tools[$name] ??= ['description' => $description, 'input_schema' => $schema, 'forced' => $forced, 'rules' => $rules, 'run' => $run];
    }

    private function builtin(string $name, array $given, array $rules): void
    {
        $about = self::own()[$name] ?? null;
        if ($about === null) {
            $this->missing[] = ['tool' => $name, 'why' => 'This edition of Socket does not have it'];

            return;
        }
        $web = new Web($this->settings);
        $files = new Files($this->project);
        $description = $about['description'];
        $run = match ($name) {
            'http_request' => $web->request(...),
            'web_search' => $web->search(...),
            'web_scrape' => $web->page(...),
            'storage_read' => $files->read(...),
            'storage_write' => $files->write(...),
            default => null,
        };
        if ($run === null) {
            $chosen = Database::chosen($given['schemas'] ?? []);
            $database = new Database($this->project, $chosen);
            $tables = $database->described();
            if ($tables === '') {
                $names = array_merge(...array_values(array_map(fn ($schema, $some) => array_map(fn ($one) => "{$schema}.{$one}", $some), array_keys($chosen), $chosen)));
                $this->missing[] = ['tool' => $name, 'why' => $names === [] ? 'No tables were chosen for it' : 'Socket does not know the tables that were chosen for it ('.mb_strcut(implode(', ', $names), 0, 300).'). It knows those that were made through it, in the SQL editor for example.'];

                return;
            }
            if ($name === 'database_query') {
                $run = $database->query(...);
                $description = "Run a read-only SQL SELECT query against the project database (PostgreSQL syntax).\n\n{$tables}\n\nUsage:\n- Only one SELECT statement is allowed, with common built-in functions\n- Use the exact table and column names shown above\n- Ask for the rows and columns you need, with LIMIT: at most 1000 rows come back";
            } else {
                $run = $database->write(...);
                $description = "Insert, update, or delete records in the project database.\n\n{$tables}\n\nUsage:\n- table: bare name ('customers') or schema-qualified ('public.customers')\n- insert: set data to an object (one row) or array of objects (batch)\n- update: data = columns to set, where = filter (required)\n- delete: where = filter (required, no mass deletes)\n- where: every column has to equal the given value";
            }
            unset($given['schemas']);
        }
        $this->add($name, $description, $about['input_schema'], $given, $rules, fn (array $arguments) => $run($arguments));
    }

    private function custom(array $row, array $given, array $rules): void
    {
        $tool = $row['tool_id'] === null ? null : $this->own->one('ai.tools', ['id' => $row['tool_id']]);
        if ($tool === null) {
            $this->missing[] = ['tool' => (string) $row['tool_name'], 'why' => 'It was deleted'];

            return;
        }
        try {
            $config = (new Sealed($this->project))->needed('tool', $tool['id'], json_decode($tool['config'] ?? '{}', true) ?: []);
        } catch (\RuntimeException $error) {
            $this->missing[] = ['tool' => $tool['name'], 'why' => $error->getMessage()];

            return;
        }
        $schema = json_decode($tool['input_schema'] ?? '{}');
        $this->add(self::name($tool['name']), $tool['description'], $schema instanceof \stdClass ? get_object_vars($schema) : [], $given, $rules,
            fn (array $arguments) => Web::own($config, $arguments, (int) ($config['timeout_seconds'] ?? $this->settings->get('CUSTOM_TOOL_TIMEOUT')), (int) $this->settings->get('MAX_TOOL_OUTPUT_LENGTH'), $this->project->url()));
    }

    /** One tool for all the knowledge bases of an agent */
    private function knowledge(string $agent, array $more, array $keys): void
    {
        $chosen = [];
        foreach ($this->own->all('ai.agent_knowledge_bases', ['agent_id' => $agent], 'created_at, id') as $row) {
            $config = json_decode($row['config'] ?: '{}', true) ?: [];
            $chosen[$row['knowledge_base_id']] = ['id' => $row['knowledge_base_id']] + array_intersect_key($config, array_flip(['top_k', 'retrieval_method', 'similarity_threshold', 'filter_metadata', 'source_ids', 'max_context_tokens']));
        }
        foreach ($more as $one) {
            // What comes with the run goes before what the agent has
            $chosen[$one['id']] = $one;
        }
        $rows = $chosen === [] ? [] : array_column($this->own->all('ai.knowledge_bases', ['id' => array_keys($chosen)]), null, 'id');
        $chosen = array_intersect_key($chosen, $rows);
        if ($chosen === []) {
            return;
        }
        $usual = (int) $this->settings->get('KB_DEFAULT_MAX_CONTEXT_TOKENS');
        $properties = ['query' => ['type' => 'string', 'description' => 'What to look for, as a question or in the words that a text about it would use']];
        $names = array_map(fn ($id) => $rows[$id]['name'], array_combine(array_keys($chosen), array_keys($chosen)));
        if (count($chosen) === 1) {
            $id = array_key_first($chosen);
            $room = (int) ($chosen[$id]['max_context_tokens'] ?? $usual);
            $description = trim("Search the '{$names[$id]}' knowledge base. {$rows[$id]['description']}");
        } else {
            $room = $usual;
            $description = "Search across knowledge bases:\n".implode("\n", array_map(fn ($id) => "- {$names[$id]}".(trim((string) $rows[$id]['description']) === '' ? '' : ": {$rows[$id]['description']}"), array_keys($chosen)))."\nUse the knowledge_base_names parameter to target specific ones, or omit it to search all.";
            $properties['knowledge_base_names'] = ['type' => 'array', 'items' => ['type' => 'string', 'enum' => array_values(array_unique($names))], 'description' => 'Only look into these'];
        }
        $this->add('knowledge_search', $description, ['type' => 'object', 'properties' => $properties, 'required' => ['query']], [], [], function (array $arguments) use ($chosen, $names, $room, $keys) {
            $question = $arguments['query'] ?? null;
            if (! is_string($question) || trim($question) === '') {
                return 'Error: query is required';
            }
            $only = $arguments['knowledge_base_names'] ?? [];
            $only = is_string($only) ? [$only] : (is_array($only) ? $only : []);
            $in = $only === [] ? $chosen : array_filter($chosen, fn ($one) => in_array($names[$one['id']], $only, true));
            if ($in === []) {
                return 'Error: there is no knowledge base of that name. There are: '.implode(', ', $names);
            }
            $look = new Knowledge\Context($this->project, $this->settings, $this->keys);
            $began = \Socket\Core\Support\Time::now();
            $question = mb_substr($question, 0, 20_000);
            $found = $look->look($question, array_values($in), $room, $this->cites === null ? null : fn (array $items) => $this->cites->found($items, 'knowledge_search', $this->call), $keys);
            $this->looks[] = ['id' => $look->keep($question, array_values($in), $room, $found, $began), 'items' => Knowledge\Context::light(Given::things($found['retrieved_context']))];
            $wrong = array_map(fn ($one) => ($names[$one['knowledge_base_id']] ?? $one['knowledge_base_id']).': '.mb_substr(strtok($one['message'], "\n") ?: 'unknown error', 0, 160), array_filter($found['errors'], fn ($one) => $one['type'] === 'kb_retrieval_error'));
            $text = trim($found['formatted_context'].($wrong === [] ? '' : "\n\n[knowledge_search errors: ".implode('; ', $wrong).']'));

            return $text === '' ? 'Nothing in the knowledge base fits this.' : $text;
        });
    }

    private function server(array $row): void
    {
        $config = json_decode($row['config'] ?? '{}', true) ?: [];
        try {
            $server = new Mcp($row['url'], (new Headers($this->project))->needed($row), (int) $this->settings->get('MCP_TOOL_TIMEOUT'), $this->project->url());
            $tools = $server->tools();
        } catch (\RuntimeException $error) {
            // The agent goes on without it, as it does when a server is switched off
            $this->project->host?->log('ai', 'warning', "The tools of the MCP server {$row['name']} are missing: {$error->getMessage()}");
            $this->missing[] = ['tool' => "mcp__{$row['name']}", 'why' => mb_strcut($error->getMessage(), 0, 500)];

            return;
        }
        $only = is_array($config['allowed_tools'] ?? null) ? $config['allowed_tools'] : null;
        $cited = json_decode($row['citation_mapping'] ?? 'null', true) ?? [];
        foreach ($tools as $tool) {
            if ($only !== null && ! in_array($tool['name'], $only, true)) {
                continue;
            }
            $name = self::name("mcp__{$row['name']}__{$tool['name']}");
            $this->add($name, $tool['description'], $tool['input_schema'], [], [], function (array $arguments) use ($server, $tool, $name, $cited) {
                [$text, $failed] = $server->call($tool['name'], $arguments);
                if ($failed || $text === '') {
                    return $failed ? mb_strcut('Error: '.$text, 0, 50_000) : '(empty response)';
                }

                return mb_strcut($this->cites?->result($text, $name, $arguments, $cited[$tool['name']] ?? null, $this->call) ?? $text, 0, 50_000);
            });
        }
    }

    /** All providers take these letters, and at most 64 of them */
    private static function name(string $name): string
    {
        $plain = preg_replace('/[^A-Za-z0-9_-]/', '_', $name);

        return strlen($plain) <= 64 ? $plain : substr($plain, 0, 55).'_'.substr(hash('sha256', $name), 0, 8);
    }

    /** @return list<array{name:string,description:string,input_schema:array}> what the model is told */
    public function told(): array
    {
        return array_map(fn ($name, $tool) => ['name' => $name, 'description' => $tool['description'], 'input_schema' => $tool['input_schema']], array_keys($this->tools), $this->tools);
    }

    public function has(string $name): bool
    {
        return isset($this->tools[$name]);
    }

    /** What a call will really be made with */
    public function settled(string $name, array $arguments): array
    {
        return $this->tools[$name]['forced'] + $arguments;
    }

    /** @return ?array{action:string,message:string} what the owner's rules for this tool say */
    public function ruled(string $name, array $arguments): ?array
    {
        return Rules::first($this->tools[$name]['rules'], $arguments);
    }

    /** @return array{0:string,1:bool} what it said, and whether it went wrong */
    public function run(string $name, array $arguments, ?string $call = null): array
    {
        $this->call = $call;
        try {
            $said = ($this->tools[$name]['run'])($arguments);
        } catch (Stopped $stopped) {
            throw $stopped;
        } catch (\Throwable $error) {
            $this->project->host?->log('ai', 'error', "The tool {$name} failed: {$error->getMessage()}", ['at' => basename($error->getFile()).':'.$error->getLine()]);

            return ['Error: '.($error instanceof \RuntimeException && $error::class === \RuntimeException::class ? $error->getMessage() : 'The tool failed. The project\'s logs say why.'), true];
        }

        return [$said, preg_match('/^(\{"error":|\{"success":false|Error: )/', $said) === 1];
    }
}
