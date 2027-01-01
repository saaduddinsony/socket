<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Net;
use Socket\Core\Support\Time;

/** Lets an agent answer: it thinks, uses its tools, looks at what they said, and goes on until it is done */
final class Runner
{
    private Own $own;

    private Keeper $sessions;

    /** How long people took to say yes or no */
    public float $waited = 0;

    /** @var ?\Closure(array):void where the events of a run go while it works */
    private ?\Closure $send = null;

    private array $row = [];

    /** Whether whoever listens can be asked for a yes */
    private bool $asks = false;

    /** @var list<array> */
    private array $events = [];

    private float $spoke = 0;

    private float $marked = 0;

    private ?\Closure $above = null;

    /** Until when the run may take, in seconds since 1970 */
    private float $until = 0;

    /** How often a person was asked */
    private int $asked = 0;

    /** What this run may cite, when it is asked to */
    private ?Citations $cites = null;

    public function __construct(private Project $project, private Settings $settings, private Keys $keys, ?Keeper $keeper = null)
    {
        $this->own = new Own($project);
        $this->sessions = $keeper ?? new Sessions($project);
    }

    /**
     * Everything that can be wrong with a request, before anything is said or paid for
     *
     * @param  array{workflow?:string,team?:string}  $part  the run of a workflow or a team that this is a part of. Then there is no conversation.
     * @param  ?\Closure(array):array  $open  gives the session, whether it is new, and the run, where neither is an agent's
     * @return array what run() takes
     */
    public function prepare(array $agent, array $body, bool $stream, array $part = [], ?\Closure $open = null): array
    {
        $bad = fn (string $message, int $status = 400) => throw new Fail($status, 'bad_request', $message);
        $message = $body['message'] ?? null;
        if (! is_string($message) || trim($message) === '') {
            $bad($message === null || $message === '' ? 'message is required' : 'message must be text');
        }
        $name = $body['session_id'] ?? null;
        Sessions::check($name);
        $given = (new Given($this->project, $this->settings, $this->keys))->check($body, $stream);
        $keys = $body['provider_keys'] ?? [];
        is_array($keys) || $bad('provider_keys must be an object');
        foreach ($keys as $provider => $key) {
            in_array($provider, Models::PROVIDERS, true) || $bad("Unknown provider in provider_keys: {$provider}");
            (is_string($key) && preg_match('/^[\x21-\x7e]{1,1000}$/D', $key)) || $bad("provider_keys.{$provider} is not an API key");
        }
        $settings = json_decode($agent['settings'] ?? '{}', true) ?: [];
        $number = function (string $field, float $least, float $most) use ($body, $settings, $bad): ?float {
            $value = $body[$field] ?? $settings[$field] ?? null;
            if ($value === null || $value === '') {
                return null;
            }
            if (! is_numeric($value) || $value < $least || $value > $most) {
                isset($body[$field]) && $bad("{$field} must be a number from {$least} to {$most}");

                return is_numeric($value) ? max($least, min($most, (float) $value)) : null;
            }

            return (float) $value;
        };
        $format = $body['response_format'] ?? null;
        $format === null || is_array($format) || $bad('response_format must be an object');
        $effort = $settings['reasoning_effort'] ?? null;
        $model = trim((string) ($agent['model'] ?: $this->settings->get('AGENT_DEFAULT_MODEL')));
        $spare = is_string($settings['fallback_model'] ?? null) && trim($settings['fallback_model']) !== '' ? trim($settings['fallback_model']) : null;

        $job = [
            'agent' => $agent, 'stream' => $stream, 'message' => $message, 'model' => $model, 'key' => $this->keys->for($model, $keys), 'spare' => $spare === $model ? null : $spare, 'keys' => $keys,
            'given' => $given,
            'steps' => (int) max(1, min(200, is_numeric($settings['max_steps'] ?? null) ? $settings['max_steps'] : 25)),
            'seconds' => (int) ($number('timeout_seconds', 1, 7200) ?? 600),
            'room' => (int) max(2000, $number('max_context_tokens', 0, 2_000_000) ?? $this->settings->get('DEFAULT_MAX_CONTEXT_TOKENS')),
            'options' => array_filter([
                'effort' => is_string($effort) && in_array($effort, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], true) ? $effort : null,
                'temperature' => $number('temperature', 0, 2),
                'max_tokens' => ($longest = $number('max_tokens', 1, 1_000_000)) === null ? null : (int) $longest,
                'response_format' => $format,
            ], fn ($one) => $one !== null),
        ];
        if ($open !== null) {
            return $job + $open($job);
        }
        $sessions = new Sessions($this->project);
        if ($part !== []) {
            return $job + ['session' => ['id' => null, 'session_id' => null], 'new' => true, 'run' => $sessions->begin(null, $agent, $model, $message, $part)];
        }
        // It is in the list from here on, so that an answer of 200 always has a run behind it
        [$session, $new] = $sessions->open($agent['id'], $name);

        return $job + ['session' => $session, 'new' => $new, 'run' => $sessions->begin($session, $agent, $model, $message)];
    }

    /**
     * Besides what prepare() makes, a team gives: "equip" to put tools into the box in place of the agent's, "hooks", "cites" that
     * its members share, "above", which tells the team that its member is alive, "last" when only the last answer counts, and "first",
     * which has the members work before the model does, and gives what to ask the model then, or null when the answer is there.
     *
     * @param ?\Closure(?array):void $send takes each event, or null when it only has to show that work goes on
     * @return array the last event
     */
    public function run(array $job, ?\Closure $send = null): array
    {
        $this->send = $send;
        $this->asks = $job['stream'];
        $this->spoke = $this->marked = microtime(true);
        $this->until = $this->spoke + $job['seconds'];
        $this->events = [];
        if ($this->project->db->mysql) {
            // A model may think for longer than a host lets a quiet connection live
            $this->project->db->raw('set session wait_timeout = 7200');
        }
        [$session, $new, $this->row] = [$job['session'], $job['new'], $job['run']];
        $made = ['content' => '', 'usage' => [], 'steps' => 0, 'calls' => [], 'reasoning' => [], 'model' => $job['model'], 'error' => null, 'handler' => null, 'context' => null, 'cited' => []];
        $this->above = $job['above'] ?? null;
        $this->cites = $job['cites'] ?? null;
        $this->cites ??= $job['given']['cites'] ? new Citations($this->project, $job['stream'] ? fn (array $event) => $this->tell($event) : null) : null;
        $before = Net::$meanwhile;
        Net::$meanwhile = fn () => $this->meanwhile();
        $job['context'] = '';
        $items = [];
        try {
            ['text' => $job['context'], 'items' => $items, 'context' => $made['context'], 'handler' => $made['handler']] = (new Given($this->project, $this->settings, $this->keys))->find($job['given'], $job['message'], (int) $this->settings->get('KB_DEFAULT_MAX_CONTEXT_TOKENS'), $job['keys'], $session['id'] === null ? null : fn () => $this->sessions->history($session, $this->row, null, 20_000));
        } catch (\Throwable $error) {
            // The agent answers without it, as it does when nothing was found
            $this->project->host?->log('ai', 'warning', "The context of the run {$this->row['run_id']} is missing: {$error->getMessage()}");
            $made['warnings'][] = 'What was to be looked up before the run is missing. '.($error instanceof Fail || $error instanceof LlmError ? $error->getMessage() : 'The project\'s logs say why.');
        }
        $seen = count($items);
        $this->tell(['type' => 'start', 'run_id' => $this->row['run_id'], 'session_id' => $session['session_id'], 'context_handler_id' => $made['handler'], 'reasoning_requested' => isset($job['options']['effort'])], false);
        try {
            // These come first, since the text says [1] to [n] for them
            $this->cites?->found($items);
            $new || $this->cites === null || $this->sessions->carry($session, $this->cites);
            $ask = isset($job['first']) ? $job['first']($made) : $job['message'];
            if ($ask === null) {
                $this->tell(['type' => 'chunk', 'content' => $made['content']], false);
            } else {
                $this->work(['message' => $ask] + $job, $session, $made);
            }
        } catch (LlmError|Fail $error) {
            $made['error'] = $error->getMessage();
            $made['why'] = $error;
        } catch (Stopped $stopped) {
            $made['error'] = $stopped->getMessage();
        } catch (\Throwable $error) {
            $this->project->host?->log('ai', 'error', "The run {$this->row['run_id']} failed: {$error->getMessage()}", ['at' => basename($error->getFile()).':'.$error->getLine()]);
            $made['error'] = 'Something went wrong in Socket. The project\'s logs say what.';
        } finally {
            Net::$meanwhile = $before;
        }
        if ($made['error'] !== null) {
            $this->tell(['type' => 'error', 'error' => $made['error'], 'run_id' => $this->row['run_id']], false);
        }
        if ($this->cites !== null && ! $this->cites->none()) {
            [$made['content'], $made['cited']] = $this->cites->finish($made['content']);
        }
        $this->sessions->end($this->row, $made, $this->events);
        $this->cites === null || $this->sessions->cited($this->row, $this->cites, $made['cited']);
        $done = [
            'type' => 'complete', 'run_id' => $this->row['run_id'], 'session_id' => $session['session_id'], 'context_handler_id' => $made['handler'], 'content' => $made['content'],
            'status' => $made['error'] === null ? 'completed' : 'failed', 'steps' => $made['steps'], 'tool_calls' => $made['calls'], 'usage' => $made['usage'] === [] ? null : $made['usage'],
            'error' => $made['error'], 'retrieved_items' => $seen, 'is_new_session' => $new,
        ] + (empty($made['warnings']) ? [] : ['warnings' => $made['warnings']]);
        if ($this->cites !== null && ! $this->cites->none()) {
            $done += ['citations' => $made['cited']] + ($job['stream'] ? [] : ['citation_candidates' => $this->cites->all()]);
        }
        $this->tell($done, false);

        return array_diff_key($done, ['type' => 1]) + ($job['session']['id'] === null ? ['id' => $this->row['id'], 'model' => $made['model']] : []);
    }

    private function work(array $job, array $session, array &$made): void
    {
        $agent = $job['agent'];
        $hooks = new Hooks($job['hooks'] ?? $this->hooks($agent['id']), ['run_id' => $this->row['run_id'], 'session_id' => $session['session_id'], 'agent_id' => $agent['id'], 'agent_name' => $agent['name']],
            fn (array $event) => $this->tell($event), $this->person(...), $this->project->url());
        $tools = new Tools($this->project, $this->settings, $this->keys, $this->cites);
        isset($job['equip']) ? $job['equip']($tools) : ($job['stream'] && $tools->load($agent['id'], $job['given']['runtime'], $job['keys']));
        $told = $tools->told();
        $loops = $told !== [];
        foreach ($tools->missing as ['tool' => $tool, 'why' => $why]) {
            // Without a word, an answer that lacks something would look like the model's own fault
            $this->tell(['type' => 'tool_unavailable', 'tool_name' => $tool, 'reason' => $why]);
            $made['warnings'][] = "The tool {$tool} could not be used. {$why}";
        }
        $hooks->on('OnRunStart', ['content' => $job['message']]);
        $system = trim(($agent['system_prompt'] ?? '').($job['context'] === '' ? '' : "\n\nContext:\n{$job['context']}"));
        if ($this->cites !== null && ($loops || ! $this->cites->none())) {
            $system = trim($system."\n\n".$this->cites->told());
        }
        $messages = [...$session['id'] === null ? [] : $this->sessions->history($session, $this->row, $this->cites, (int) ($job['room'] - (strlen($system) + strlen($job['message'])) / 3)), ['role' => 'user', 'content' => $job['message']]];
        // A hook that may change the answer has to see it before anybody else does
        $held = $hooks->has('PreResponse');
        for ($step = 1; $step <= $job['steps']; $step++) {
            $made['steps'] = $step;
            $loops && $this->tell(['type' => 'step_started', 'step' => $step]);
            $last = $step === $job['steps'];
            $answer = $this->ask($job, $made, $system, self::fitting($messages, $job['room']), $told, ['quiet' => $last && $loops] + $job['options'], $step, $held);
            foreach ($answer['usage'] as $what => $count) {
                $made['usage'][$what] = ($made['usage'][$what] ?? 0) + $count;
            }
            if ($answer['reasoning'] !== '') {
                $made['reasoning'][] = ['step' => $step, 'reasoning' => $answer['reasoning']] + ($answer['calls'] === [] ? [] : ['tool_calls' => array_column($answer['calls'], 'name')]);
                $this->tell(['type' => 'reasoning', 'step' => $step, 'source' => 'thinking', 'content' => $answer['reasoning']]);
            }
            $made['content'] = ($job['last'] ?? false) && trim($answer['content']) !== '' ? $answer['content'] : self::joined($made['content'], $answer['content']);
            if ($answer['calls'] === []) {
                $loops && $this->tell(['type' => 'step_completed', 'step' => $step]);
                break;
            }
            $messages[] = ['role' => 'assistant', 'content' => $answer['content'], 'calls' => $answer['calls'], 'raw' => $answer['raw']];
            foreach ($answer['calls'] as $call) {
                [$said, $failed] = $this->call($tools, $hooks, $call, $step, $made);
                $messages[] = ['role' => 'tool', 'id' => $call['id'], 'content' => $said, 'failed' => $failed];
            }
            $this->tell(['type' => 'step_completed', 'step' => $step]);
            $this->sessions->note($this->row, $this->events);
        }
        foreach ($tools->looks as $look) {
            $made['handler'] ??= $look['id'];
            // The same piece may have been found by two searches
            $known = array_column($made['context'] ?? [], 'id', 'id');
            $made['context'] ??= [['_type' => 'retrieval_diagnostics', 'source' => 'tool_calls']];
            foreach ($look['items'] as $item) {
                if (! isset($known[$item['id']])) {
                    $made['context'][] = $item;
                    $known[$item['id']] = $item['id'];
                }
            }
        }
        $checked = $hooks->on('PreResponse', ['content' => $made['content']]);
        $made['content'] = $checked['blocked'] ? $checked['message'] : $checked['what']['content'];
        if ($held && $made['content'] !== '') {
            $this->tell(['type' => 'content_delta', 'delta' => $made['content']], false);
        }
        $this->tell(['type' => 'chunk', 'content' => $made['content']], false);
        $hooks->on('OnRunComplete', ['content' => $made['content']]);
    }

    private static function joined(string $before, string $next): string
    {
        return trim($before) === '' || trim($next) === '' ? $before.$next : rtrim($before)."\n\n".ltrim($next);
    }

    private function ask(array &$job, array &$made, string $system, array $messages, array $told, array $options, int $step, bool $held): array
    {
        $gap = trim($made['content']) !== '';
        $on = function (string $kind, string $piece) use ($step, $held, &$gap) {
            if ($kind === 'reasoning') {
                $this->tell(['type' => 'reasoning_delta', 'step' => $step, 'source' => 'thinking', 'delta' => $piece], false);
            } elseif (! $held) {
                if ($gap) {
                    $piece = "\n\n".ltrim($piece);
                    if (trim($piece) === '') {
                        return;
                    }
                    $gap = false;
                }
                $this->tell(['type' => 'content_delta', 'delta' => $piece], false);
            }
        };
        while (true) {
            try {
                return (new Llm($on, fn () => $this->meanwhile()))->ask($made['model'], $job['key'], $system, $messages, $told, $options, $this->until);
            } catch (LlmError $error) {
                if ($job['spare'] === null || microtime(true) >= $this->until) {
                    throw $error;
                }
                // The other model answers from here on
                [$made['model'], $job['spare']] = [$job['spare'], null];
                try {
                    $job['key'] = $this->keys->for($made['model'], $job['keys']);
                } catch (Fail) {
                    throw $error;
                }
                $this->tell(['type' => 'model_fallback', 'model' => $made['model'], 'reason' => $error->getMessage()]);
            }
        }
    }

    /** @return array{0:string,1:bool} */
    private function call(Tools $tools, Hooks $hooks, array $call, int $step, array &$made): array
    {
        $name = $call['name'];
        $this->tell(['type' => 'tool_call', 'step' => $step, 'tool_name' => $name, 'arguments' => (object) $call['arguments']]);
        $start = microtime(true);
        $arguments = $call['arguments'];
        if (! $tools->has($name)) {
            [$said, $failed] = ["Error: there is no tool called {$name}", true];
        } elseif ($call['broken']) {
            [$said, $failed] = ['Error: the arguments were not a JSON object. Send them again.', true];
        } else {
            [$said, $failed] = $this->guarded($tools, $hooks, $name, $arguments, $call['id']);
        }
        $took = (int) round((microtime(true) - $start) * 1000);
        $made['calls'][] = ['step' => $step, 'tool_name' => $name, 'arguments' => (object) $call['arguments'], 'result' => $said, 'duration_ms' => $took];
        $this->sessions->called($this->row, $made['model'], $step, count($made['calls']), $name, $call['arguments'], $said, $failed, $took);
        $this->tell(['type' => 'tool_result', 'step' => $step, 'tool_name' => $name, 'result_preview' => mb_strcut($said, 0, 500), 'duration_ms' => $took]);

        return [$said, $failed];
    }

    /** @return array{0:string,1:bool} */
    private function guarded(Tools $tools, Hooks $hooks, string $name, array $arguments, ?string $call): array
    {
        $no = fn (string $why) => ["Error: this call was not allowed. {$why}", true];
        $settled = $tools->settled($name, $arguments);
        $rule = $tools->ruled($name, $settled);
        if ($rule !== null) {
            [$yes, $why] = $rule['action'] === 'ask' ? $this->person($name, $arguments, $rule['message'], 300) : [false, $rule['message']];
            if (! $yes) {
                return $no($why);
            }
        }
        $asked = $hooks->on('PreToolUse', ['tool_name' => $name, 'tool_input' => $settled]);
        if ($asked['blocked']) {
            return $no($asked['message']);
        }
        $input = $asked['what']['tool_input'];
        if ($input !== $settled) {
            // What came back from a hook goes past the owner's rules once more
            $input = $tools->settled($name, $input);
            if (($rule = $tools->ruled($name, $input)) !== null) {
                return $no($rule['message']);
            }
        }
        if (str_starts_with($name, Team\Run::HANDS)) {
            $hooks->on('OnDelegation', ['tool_name' => $name, 'tool_input' => $input]);
        }
        if ($this->left() <= 0) {
            throw new Stopped('The run took longer than it may');
        }
        $looked = count($tools->looks);
        [$said, $failed] = $tools->run($name, $input, $call);
        foreach (array_slice($tools->looks, $looked) as $look) {
            $this->tell(['type' => 'context_handler_created', 'context_handler_id' => $look['id'], 'tool_name' => $name]);
        }
        $hooks->on('PostToolUse', ['tool_name' => $name, 'tool_input' => $input, 'tool_result' => mb_strcut($said, 0, 50_000)]);

        return [$said, $failed];
    }

    /** Waits for somebody to say yes or no. @return array{0:bool,1:string} */
    private function person(string $tool, array $input, string $message, int $seconds): array
    {
        if ($this->send === null || ! $this->asks) {
            return [false, 'This needs somebody\'s yes, which only a run with a stream can wait for'];
        }
        $question = $this->sessions->wait($this->row, ++$this->asked);
        $this->tell(['type' => 'approval_requested', 'run_id' => $this->row['run_id'], 'approval_id' => $question, 'tool_name' => $tool, 'tool_input' => (object) $input, 'message' => $message !== '' ? $message : "Allow {$tool}?"]);
        $start = microtime(true);
        $said = null;
        while (microtime(true) < $start + $seconds) {
            usleep(500_000);
            $this->meanwhile();
            if (($said = $this->sessions->decided($this->row)) !== null) {
                break;
            }
        }
        // The time a person took is not the model's
        $this->waited(microtime(true) - $start);
        $this->sessions->waited($this->row);
        if ($said === null) {
            return [false, 'Nobody answered in time'];
        }
        $reason = is_string($said['reason'] ?? null) ? mb_strcut($said['reason'], 0, 1000) : '';

        return [$said['approved'] === true, $said['approved'] === true ? '' : ($reason !== '' ? $reason : 'It was declined')];
    }

    /** @return list<array> */
    private function hooks(?string $agent): array
    {
        return $agent === null ? [] : array_map(fn ($row) => ['config' => json_decode($row['config'], true) ?: []] + $row, $this->own->all('ai.hooks', ['agent_id' => $agent, 'enabled' => $this->project->db->mysql ? 1 : 'true'], 'position, created_at, id'));
    }

    /** Somebody took this long to answer, or a member of the team waited for them */
    public function waited(float $seconds): void
    {
        $this->waited += $seconds;
        $this->until += $seconds;
    }

    /** What a member of the team did, among the events of the team */
    public function pass(array $event, bool $keep): void
    {
        $this->tell($event, $keep);
    }

    public function left(): float
    {
        return $this->until - microtime(true);
    }

    private function tell(array $event, bool $keep = true): void
    {
        if ($keep) {
            $this->events[] = $event;
        }
        if ($this->send !== null) {
            $this->spoke = microtime(true);
            ($this->send)(['event' => $event['type']] + $event);
        }
    }

    /** Shows whoever listens, and whoever looks later, that the run is alive */
    public function meanwhile(): bool
    {
        $now = microtime(true);
        if ($this->send !== null && $now - $this->spoke > 12) {
            $this->spoke = $now;
            ($this->send)(null);
        }
        $this->above !== null && ($this->above)();
        if ($now - $this->marked > 10) {
            $this->marked = $now;
            if (! $this->sessions->alive($this->row)) {
                throw new Stopped('The session was deleted');
            }
        }

        return true;
    }

    /** Old answers of tools go first when it gets too much for the model */
    private static function fitting(array $messages, int $room): array
    {
        $size = fn (array $message) => (strlen($message['content']) + strlen((string) json_encode($message['calls'] ?? []))) / 3;
        $all = array_sum(array_map($size, $messages));
        $end = count($messages) - 1;
        // Those of the last step are still to be read
        while ($end > 0 && $messages[$end]['role'] === 'tool') {
            $end--;
        }
        for ($at = 0; $at < $end && $all > $room; $at++) {
            if ($messages[$at]['role'] === 'tool' && strlen($messages[$at]['content']) > 300) {
                $all -= $size($messages[$at]);
                $messages[$at]['content'] = '[This answer was left out to save room. Ask again if you need it.]';
            }
        }

        return $messages;
    }
}
