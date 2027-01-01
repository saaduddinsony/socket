<?php

namespace Socket\Core\Ai;

use Socket\Core\Support\Outside;

/** What an owner put between an agent and the world: rules, questions to a person, and calls to a server of their own */
final class Hooks
{
    public const EVENTS = ['OnDelegation', 'OnRunComplete', 'OnRunStart', 'PostToolUse', 'PreResponse', 'PreToolUse'];

    public const TYPES = ['approval', 'http', 'rule'];

    /** Only these can hold something back */
    private const BLOCKING = ['PreToolUse', 'PreResponse'];

    private const OF_TOOLS = ['OnDelegation', 'PreToolUse', 'PostToolUse'];

    /** @param list<array> $hooks rows of ai.hooks, in order @param \Closure(array):void $emit @param \Closure(string,array,string,int):array{0:bool,1:string} $ask a person: tool, input, message, seconds */
    public function __construct(private array $hooks, private array $about, private \Closure $emit, private \Closure $ask, private string $home) {}

    public function has(string $event): bool
    {
        return in_array($event, array_column($this->hooks, 'event'), true);
    }

    /** What is wrong with a hook that somebody wants to add, or null */
    public static function wrong(string $event, string $type, mixed $config, mixed $matcher): ?string
    {
        if (! is_array($config) || ($config !== [] && array_is_list($config))) {
            return 'config must be an object';
        }
        if (! in_array($event, self::EVENTS, true)) {
            return "unknown hook event '{$event}'; expected one of ".implode(', ', self::EVENTS);
        }
        if (! in_array($type, self::TYPES, true)) {
            return "unknown hook type '{$type}'; expected one of ".implode(', ', self::TYPES);
        }
        if ($type !== 'http' && ! in_array($event, self::BLOCKING, true)) {
            return "'{$type}' hooks cannot be used with '{$event}': that event cannot block";
        }
        if ($matcher !== null && $matcher !== '' && ! in_array($event, self::OF_TOOLS, true)) {
            return "matcher is not supported for '{$event}': that event carries no tool name";
        }
        if ($matcher !== null && ! is_string($matcher)) {
            return 'matcher must be text';
        }
        if ($type === 'http' && ! preg_match('#^https?://[^\s/]+#i', is_string($config['url'] ?? null) ? $config['url'] : '')) {
            return 'http hooks require a url';
        }
        if ($type === 'rule') {
            $rules = self::rules($config);
            if (! is_array($rules) || $rules === []) {
                return "rule hooks require a 'condition', or field, operator and value, or a non-empty 'rules' list";
            }
            foreach (array_values($rules) as $at => $rule) {
                if (($error = Rules::wrong($rule)) !== null) {
                    return "rule at index {$at}: {$error}";
                }
            }
        }

        return null;
    }

    private static function rules(array $config): mixed
    {
        return isset($config['condition']) || isset($config['field']) ? [$config] : $config['rules'] ?? [];
    }

    /** The name of a tool, a list "a,b" or "a|b", or a pattern "mcp__*" */
    private static function meant(?string $matcher, string $tool): bool
    {
        if ($matcher === null || trim($matcher) === '' || trim($matcher) === '*') {
            return true;
        }
        foreach (preg_split('/[,|]/', $matcher) as $one) {
            if (fnmatch(trim($one), $tool, FNM_NOESCAPE)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Asks every hook of an event, until one says no.
     *
     * @param  array{tool_name?:string,tool_input?:array,tool_result?:string,content?:string}  $what
     * @return array{blocked:bool,message:string,what:array} what is left of it afterwards
     */
    public function on(string $event, array $what): array
    {
        $blocks = in_array($event, self::BLOCKING, true);
        foreach ($this->hooks as $hook) {
            if ($hook['event'] !== $event || (in_array($event, self::OF_TOOLS, true) && ! self::meant($hook['matcher'], $what['tool_name'] ?? ''))) {
                continue;
            }
            $config = $hook['config'];
            $input = $what['tool_input'] ?? ['content' => $what['content'] ?? ''];
            [$no, $message, $modified] = match ($hook['type']) {
                'rule' => $this->rule(self::rules($config), $input, $what),
                'approval' => $this->person($what['tool_name'] ?? $event, $input, (string) ($config['message'] ?? ''), (int) ($config['timeout'] ?? $config['timeout_seconds'] ?? 300)),
                // A gate that cannot be asked stays shut, unless its owner wants it otherwise
                default => isset($hook['wrong']) ? [$blocks && ($config['on_error'] ?? 'deny') !== 'allow', $hook['wrong'], []] : $this->server($config, $event, $what, $blocks),
            };
            $modified = $blocks ? array_intersect_key($modified, $what) : [];
            ($this->emit)(array_filter(['type' => 'hook_result', 'hook_event' => $event, 'hook_type' => $hook['type'], 'hook_id' => $hook['id'], 'tool_name' => $what['tool_name'] ?? null, 'message' => $message], fn ($one) => $one !== null && $one !== '')
                + ['blocked' => $blocks && $no, 'modified' => $modified !== []]);
            if ($blocks && $no) {
                return ['blocked' => true, 'message' => $message !== '' ? $message : 'This is not allowed', 'what' => $what];
            }
            $what = $modified + $what;
        }

        return ['blocked' => false, 'message' => '', 'what' => $what];
    }

    private function rule(array $rules, array $input, array $what): array
    {
        $said = Rules::first($rules, $input);
        if ($said !== null && $said['action'] === 'ask') {
            return $this->person($what['tool_name'] ?? 'PreResponse', $input, $said['message'], 300);
        }

        return [$said !== null, $said['message'] ?? '', []];
    }

    private function person(string $tool, array $input, string $message, int $seconds): array
    {
        [$yes, $reason] = ($this->ask)($tool, $input, $message, max(5, min(3600, $seconds)));

        return [! $yes, $yes ? '' : ($reason !== '' ? $reason : 'Nobody allowed this'), []];
    }

    /** A server answers 200 with {"decision": "deny", "message": "…"}, or with "tool_input" or "content" in place of what was there */
    private function server(array $config, string $event, array $what, bool $blocks): array
    {
        $headers = ['content-type' => 'application/json', 'user-agent' => 'Socket'];
        foreach (is_array($config['headers'] ?? null) ? $config['headers'] : [] as $name => $value) {
            is_scalar($value) && $headers[(string) $name] = (string) $value;
        }
        $body = json_encode(['event' => $event] + $this->about + $what, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
        $answer = Outside::request('POST', (string) $config['url'], $headers, $body, 1000 * max(1, min(60, (int) ($config['timeout'] ?? 10))), 1_000_000, $this->home);
        if ($answer['status'] < 200 || $answer['status'] > 299) {
            // A gate that does not answer stays shut, unless its owner wants it otherwise
            return [$blocks && ($config['on_error'] ?? 'deny') !== 'allow', 'The server that has to allow this did not answer', []];
        }
        $said = json_decode($answer['body'], true);
        $said = is_array($said) ? $said : [];
        $word = strtolower((string) (is_scalar($said['decision'] ?? $said['action'] ?? null) ? $said['decision'] ?? $said['action'] : ''));
        $no = in_array($word, ['deny', 'block', 'reject'], true) || ($said['allow'] ?? $said['allowed'] ?? $said['approved'] ?? true) === false || ($said['blocked'] ?? $said['block'] ?? false) === true;
        $modified = array_filter(['tool_input' => is_array($said['tool_input'] ?? null) ? $said['tool_input'] : null, 'content' => is_string($said['content'] ?? null) ? $said['content'] : null], fn ($one) => $one !== null);

        return [$no, is_string($text = $said['message'] ?? $said['reason'] ?? '') ? mb_strcut($text, 0, 1000) : '', $modified];
    }
}
