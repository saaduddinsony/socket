<?php

namespace Socket\Core\Dashboard\Copilot;

use Socket\Core\Ai\Api;
use Socket\Core\Ai\Citations;
use Socket\Core\Ai\Keeper;
use Socket\Core\Ai\Keys;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Models;
use Socket\Core\Ai\Runner;
use Socket\Core\Ai\Settings;
use Socket\Core\Ai\Stopped;
use Socket\Core\Ai\Tools;
use Socket\Core\Dashboard\Query;
use Socket\Core\Dashboard\Who;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Resource;
use Socket\Core\Support\Uuid;

/**
 * The assistant beside every page of the dashboard. It belongs to one person and one project, reads with
 * that person's role, and changes nothing: it shows SQL, and the person's own press runs it.
 */
final class ProjectCopilot implements Keeper
{
    /** What "auto" stands for: the first of these that the project has a key for. They are good at calling tools, and not the most expensive ones. */
    private const AUTO = ['claude-sonnet-5-5', 'gpt-5.2', 'gemini/gemini-2.5-pro'];

    private const ROLES = [Who::OWNER => 'Owner', Who::ADMINISTRATOR => 'Administrator', Who::DEVELOPER => 'Developer', Who::READ_ONLY => 'Read-only'];

    private const STEPS = 12;

    private const MOST_QUESTION = 8000;

    private const HISTORY = 30;

    private const MOST_HISTORY = 60_000;

    /** So many rows of a change are kept with the chat, and so much of each value */
    private const ROWS = 20;

    private const VALUE = 500;

    private const FORGOTTEN = '(This answer was written while you could read more than now, and may hold values that are kept from you today. So it is left out. Look again if you need it.)';

    /** What to write into the record of who did what @var ?array{0:string,1:array<string,mixed>} */
    public ?array $named = null;

    private Store $store;

    private Settings $settings;

    private string $question = '';

    private string $written = '';

    private bool $asked = false;

    private bool $left = false;

    /** What the note under an answer says, which doesn't depend on the model to say it */
    private string $note = '';

    private ?string $code = null;

    private ?Toolbox $tools = null;

    /** @var array{read_rows:bool,kept_version:int} */
    private array $sight = ['read_rows' => false, 'kept_version' => 0];

    /** @param \Closure(string,string):bool $may whether this person's role opens an address of the dashboard */
    public function __construct(private Project $project, private Who $who, private \Closure $may)
    {
        $this->store = new Store($project, $who->id);
        $this->settings = new Settings($project);
    }

    public function answer(string $method, string $path, array $body): Reply
    {
        try {
            return $this->route($method, $path, $body) ?? self::refusal(405, 'refused', 'This address does not take that');
        } catch (Fail $fail) {
            return self::refusal($fail->status, $fail->errorCode, $fail->getMessage());
        }
    }

    private static function refusal(int $status, string $code, string $message): Reply
    {
        return Reply::json(['code' => $code, 'message' => $message, 'error' => ['message' => $message]], $status);
    }

    private function route(string $method, string $path, array $body): ?Reply
    {
        if ($path === '/sessions') {
            return match ($method) {
                'GET' => Reply::json(['session' => $this->store->current()]), 'POST' => Reply::json(['id' => $this->store->current()['id']]), default => null,
            };
        }
        if ($path === '/settings') {
            return match ($method) {
                'GET' => Reply::json($this->options()), 'PATCH' => $this->save($body), default => null,
            };
        }
        if ($path === '/columns') {
            return match ($method) {
                'GET' => Reply::json($this->scope()->shown()), 'POST', 'DELETE' => $this->column($method === 'POST', $body), default => null,
            };
        }
        if (preg_match('#^/changes/([^/]+)$#D', $path, $m)) {
            return $method === 'POST' ? Reply::json(['change' => $this->decide($m[1], $body['decision'] ?? null)]) : null;
        }
        if (! preg_match('#^/sessions/([^/]+)(/messages|/chat)?$#D', $path, $m)) {
            throw new Fail(404, 'not_found', 'There is nothing here');
        }
        $session = $this->store->mine($m[1]);
        switch ($method.($m[2] ?? '')) {
            case 'DELETE':
                $this->store->delete($session);

                return Reply::json(['success' => true]);
            case 'GET/messages':
                return Reply::json(['messages' => array_map(fn ($message) => ['changes' => array_map(self::shown(...), $message['changes'])] + array_diff_key($message, ['saw_rows' => 1, 'kept_version' => 1]), $this->store->messages($session))]);
            case 'POST/chat':
                return $this->chat($session, $body['message'] ?? null);
            default:
                return null;
        }
    }

    /** What the model is told of an error is not for the page, which shows the whole one */
    private static function shown(array $change): array
    {
        return ['result' => $change['result'] === null ? null : array_diff_key($change['result'], ['told' => 1])] + $change;
    }

    private function scope(): Scope
    {
        return new Scope($this->project->catalog(), $this->store->settings()['kept_columns']);
    }

    // ------------------------------------------------------------------ settings

    /** @return array{models:list<array{id:string,label:string,available:bool}>,auto:?string} */
    private function models(): array
    {
        return self::usable($this->project);
    }

    /** The model for a question outside the chat: the one chosen for the Copilot, or the best there is a key for */
    public static function modelFor(Project $project): ?string
    {
        $known = self::usable($project);
        $chosen = (new Store($project, ''))->settings()['model'];

        return in_array(['id' => $chosen, 'available' => true], array_map(fn ($one) => ['id' => $one['id'], 'available' => $one['available']], $known['models']), true) ? $chosen : $known['auto'];
    }

    private static function usable(Project $project): array
    {
        $keys = array_column((new Own($project))->all('ai.ai_provider_keys'), 'provider');
        $models = array_map(fn ($one) => ['id' => $one['value'], 'label' => $one['label'], 'available' => in_array(Models::of($one['value'])[0], $keys, true)], Settings::resource()['copilot']);
        $usable = array_column(array_filter($models, fn ($one) => $one['available']), 'id');

        return ['models' => $models, 'auto' => array_values(array_intersect(self::AUTO, $usable))[0] ?? $usable[0] ?? null];
    }

    private function options(): array
    {
        $now = $this->store->settings();

        return ['model' => $now['model'], 'read_rows' => $now['read_rows']] + $this->models() + ['problem' => null];
    }

    private function save(array $body): Reply
    {
        $set = array_intersect_key($body, ['model' => 1, 'read_rows' => 1]);
        ! array_key_exists('read_rows', $set) || is_bool($set['read_rows']) || Scope::no('read_rows must be true or false');
        ! array_key_exists('model', $set) || $set['model'] === 'auto' || in_array($set['model'], array_column($this->models()['models'], 'id'), true) || Scope::no('This model is not in the list');
        $new = $this->store->set(fn () => $set);

        return Reply::json(['model' => $new['model'], 'read_rows' => $new['read_rows']]);
    }

    private function column(bool $keep, array $body): Reply
    {
        foreach (['schema', 'table', 'column'] as $name) {
            is_string($body[$name] ?? null) && $body[$name] !== '' && strlen($body[$name]) <= 255 || Scope::no('Name the schema, the table and the column');
        }
        $one = ['schema' => $body['schema'], 'table' => $body['table'], 'column' => $body['column']];
        if ($keep && ! isset($this->scope()->tables()["{$one['schema']}.{$one['table']}"]['columns'][$one['column']])) {
            // One that is not there would stop Copilot from reading any row
            throw new Fail(404, 'refused', 'This column does not exist');
        }
        $this->store->set(function (array $now) use ($keep, $one) {
            $rest = array_values(array_filter($now['kept_columns'], fn ($other) => $other !== $one));

            // Answers that were written before may hold values of a column that is new on the list
            return $keep ? ['kept_columns' => [...$rest, $one], 'kept_version' => $now['kept_version'] + 1] : ['kept_columns' => $rest];
        });

        return Reply::json($this->scope()->shown());
    }

    // ------------------------------------------------------------------ the press of Run or Dismiss

    /** The request names the change and nothing else: what runs is the SQL that was kept when it was shown */
    private function decide(string $id, mixed $decision): array
    {
        if ($decision !== 'run' && $decision !== 'dismiss') {
            Scope::no('decision must be run or dismiss');
        }
        if ($decision === 'dismiss') {
            return $this->store->decide($id, 'dismissed');
        }
        // The role of right now, which may be lower than when the change was proposed
        if (! ($this->may)('POST', "/api/platform/pg-meta/{$this->project->ref()}/query") || ! $this->who->atLeast(Who::DEVELOPER)) {
            throw new Fail(403, 'refused', 'Your role in this project cannot run SQL.');
        }
        $change = $this->store->decide($id, 'running');
        try {
            $reply = (new Query($this->project, $this->who))->run($change['sql']);
            $said = json_decode((string) $reply->body, true, 512, JSON_BIGINT_AS_STRING);
            $result = $reply->status >= 400 ? $this->failure($said, $change['sql']) : $this->kept(is_array($said) ? $said : []);
        } catch (\Throwable $error) {
            // The database may have done it before something broke, so this claims neither
            $this->project->host?->log('api', 'error', 'Project Copilot could not finish a change: '.$error->getMessage());
            $result = ['error' => 'Something broke before the answer came. Look whether it ran before you try again.', 'unsure' => true];
        }
        $this->named = ['sql.run', ['sql' => mb_substr($change['sql'], 0, 500), 'by' => 'Project Copilot'] + (isset($result['error']) ? ['failed' => true] : [])];

        return self::shown($this->store->finish($change['id'], $result));
    }

    private function failure(array $said, string $sql): array
    {
        $text = $said['formattedError'] ?? $said['message'] ?? 'It did not work';
        if (str_starts_with((string) ($said['code'] ?? ''), '08')) {
            return ['error' => 'The connection broke before the answer came. Look whether it ran before you try again.', 'unsure' => true];
        }

        // Words of Socket's own about SQL that it has no translation for hold nothing but that SQL
        return ['error' => $text, 'told' => ($said['unavailable'] ?? false) === true ? $said['message'] : (new Plain($this->project))->error($text, $sql)];
    }

    /** The first rows, short enough to keep with the chat */
    private function kept(array $rows): array
    {
        return ['rowCount' => count($rows), 'rows' => array_map(fn ($row) => array_map(function ($value) {
            $text = is_string($value) ? $value : Safe::json($value);

            return mb_strlen($text) > self::VALUE ? Safe::clip($text, self::VALUE) : $value;
        }, $row), array_slice($rows, 0, self::ROWS))];
    }

    // ------------------------------------------------------------------ a question

    /** @return string the model that answers, or a refusal that says what is missing */
    private function model(string $wanted): string
    {
        $known = $this->models();
        if ($wanted === 'auto') {
            return $known['auto'] ?? throw new Fail(409, 'no_model', 'This project has no key of an AI provider yet.');
        }
        foreach ($known['models'] as $model) {
            if ($model['id'] === $wanted) {
                return $model['available'] ? $wanted : throw new Fail(409, 'no_key_for_model', "This project has no key for {$model['label']}.");
            }
        }
        throw new Fail(400, 'unknown_model', 'This model is not in the list.');
    }

    private function chat(string $session, mixed $message): Reply
    {
        $this->question = is_string($message) ? trim(mb_scrub($message)) : '';
        $this->question !== '' || throw new Fail(400, 'empty', 'Type a question first.');
        mb_strlen($this->question) <= self::MOST_QUESTION || throw new Fail(400, 'too_long', 'Keep a question under '.self::MOST_QUESTION.' characters.');
        $now = $this->store->settings();
        $this->sight = ['read_rows' => $now['read_rows'], 'kept_version' => $now['kept_version']];
        $model = $this->model($now['model']);
        $agent = ['id' => null, 'name' => 'Project Copilot', 'model' => $model, 'system_prompt' => $this->told(), 'settings' => json_encode(['max_steps' => self::STEPS, 'max_tokens' => 8000, 'timeout_seconds' => 900])];
        $runner = new Runner($this->project, $this->settings, new Keys($this->project), $this);
        $job = $runner->prepare($agent, ['message' => $this->question], true, [], function () use ($session) {
            $this->store->take($session);

            return ['session' => ['id' => $session, 'session_id' => $session], 'new' => false, 'run' => ['id' => $session, 'run_id' => Uuid::v4()]];
        });
        $answer = $job['run']['run_id'];

        return Api::streamed(function (\Closure $say) use ($runner, $job, $session, $answer, $now, $model) {
            $this->tools = new Toolbox($this->project, new Scope($this->project->catalog(), $now['kept_columns']), $now['read_rows'], $this->may,
                fn (array $proposal, bool $removes) => $say(['event' => 'change', 'change' => $this->store->propose($session, $answer, $proposal, $removes)]),
                fn (string $guide) => $say(['event' => 'trigger_guide', 'sequence_id' => $guide]));
            $tools = $this->tools->tools();
            $job = ['hooks' => [], 'equip' => fn (Tools $box) => $this->equip($box, $tools)] + $job;
            $runner->run($job, function (?array $event) use ($say, $session, $answer, $model, $tools) {
                switch ($event['type'] ?? null) {
                    case null:
                        $say(null);

                        return;
                    case 'content_delta':
                        $this->begin($session);
                        $this->written .= $event['delta'];
                        $say(['event' => 'delta', 'text' => $event['delta']]);
                        break;
                    case 'tool_call':
                        $this->begin($session);
                        $say(['event' => 'tool', 'label' => $tools[$event['tool_name']]['label'] ?? 'Working…']);
                        break;
                    case 'complete':
                        if ($event['status'] === 'completed') {
                            $this->note === '' || $say(['event' => 'delta', 'text' => $this->note]);
                            $say(['event' => 'complete', 'message_id' => $answer, 'content' => trim($event['content'].$this->note), 'model' => $model]);
                        } else {
                            $say(['event' => 'error', 'code' => $this->code ?? 'failed', 'error' => $event['error'], 'asked' => $this->asked]);
                        }

                        return;
                    default:
                        return;
                }
                if (! $this->left && connection_aborted()) {
                    // Somebody closed the page or pressed Stop
                    $this->left = true;
                    throw new Stopped;
                }
            });
        });
    }

    /** Nothing is kept before the model has begun to answer, so that a refusal leaves no half conversation */
    private function begin(string $session): void
    {
        if (! $this->asked) {
            $this->asked = true;
            $this->store->say($session, Uuid::v4(), 'user', $this->question);
        }
    }

    private function told(): string
    {
        $mysql = $this->project->db->mysql;

        return strtr(Resource::text('project-copilot.md'), [
            '{role}' => self::ROLES[$this->who->role] ?? 'unknown',
            '{database}' => $mysql ? "- It is ".($this->project->db->maria ? 'MariaDB' : 'MySQL').", and everything in it is written in the SQL of PostgreSQL, which Socket translates: types, policies, functions in\n  SQL and PL/pgSQL, triggers. Always write PostgreSQL. A few things have no translation, and then the answer says so."
                : '- It is PostgreSQL, on a host where the project has one database user. There are no roles besides anon, authenticated and service_role.',
            '{rows}' => $this->sight['read_rows'] ? '- You may read rows with read_rows. Read only what the question needs, and count rather than list people.'
                : "- You cannot read rows of tables: this project has that switched off. An administrator can allow it under Project Settings,\n  Project Copilot. You can propose a SELECT with propose_change, and the person sees the rows.",
        ]);
    }

    /** @param array<string,array> $tools */
    private function equip(Tools $box, array $tools): void
    {
        foreach ($tools as $name => $tool) {
            $box->give($name, $tool['description'], $tool['parameters'], function (array $given) use ($tool, $name) {
                try {
                    return Safe::result($tool['run']($given));
                } catch (Stopped $stopped) {
                    throw $stopped;
                } catch (Fail $refused) {
                    return Safe::result(['error' => $refused->getMessage()]);
                } catch (\Throwable $error) {
                    $this->project->host?->log('api', 'error', "The Copilot tool {$name} failed: {$error->getMessage()}", ['at' => basename($error->getFile()).':'.$error->getLine()]);

                    return Safe::result(['error' => $this->sight['read_rows'] ? $error->getMessage() : (new Plain($this->project))->error($error->getMessage())]);
                }
            });
        }
    }

    // ------------------------------------------------------------------ how a run is kept

    public function alive(array $run): bool
    {
        return ! connection_aborted() && $this->store->alive($run['id']);
    }

    public function end(array $run, array $made, array $events): void
    {
        $failed = $made['error'] !== null;
        $this->code = match (true) {
            ! $failed => null, ($made['why'] ?? null) instanceof LlmError => self::why($made['why']), ($made['why'] ?? null) instanceof Fail => $made['why']->errorCode, default => 'failed',
        };
        $left = array_map(fn ($table, $columns) => implode(', ', $columns)." in {$table}", array_keys($this->tools->left ?? []), $this->tools->left ?? []);
        $this->note = $left === [] || $failed ? '' : (trim($made['content']) === '' ? '' : "\n\n").'Not read, because they are kept from Copilot: '.implode('; ', $left).'.';
        $this->store->free($run['id']);
        if (! $failed) {
            $this->begin($run['id']);
        }
        if ($this->asked) {
            $this->store->say($run['id'], $run['run_id'], 'assistant', trim($failed ? $this->written : $made['content'].$this->note), ['guide' => $this->tools->guide ?? null, 'saw_rows' => $this->sight['read_rows'], 'kept_version' => $this->sight['kept_version']]);
        }
    }

    private static function why(LlmError $error): string
    {
        return match (true) {
            in_array($error->status, [401, 403], true) => 'key_refused', in_array($error->status, [402, 429], true) => 'rate_limited', $error->status === 404 => 'model_not_found', $error->status === 0 => 'unreachable',
            $error->status === 413 || preg_match('/context.{0,20}(length|window)|too (long|many tokens)/i', $error->getMessage()) === 1 => 'too_long', default => 'failed',
        };
    }

    /** The conversation so far, with what became of every change in it */
    public function history(array $session, array $run, ?Citations $cites, int $room): array
    {
        $history = [];
        $length = 0;
        foreach (array_reverse(array_slice($this->store->messages($session['id']), -self::HISTORY)) as $message) {
            $content = $this->said($message);
            $length += mb_strlen($content);
            if ($length > self::MOST_HISTORY && $history !== []) {
                break;
            }
            array_unshift($history, ['role' => $message['role'], 'content' => $content]);
        }
        // Providers want a conversation to start with the person, and the two to take turns
        $made = [];
        foreach ($history as $message) {
            $before = $made === [] ? 'assistant' : end($made)['role'];
            if ($before === $message['role']) {
                if ($message['role'] === 'assistant') {
                    continue;
                }
                $made[] = ['role' => 'assistant', 'content' => '(There was no answer to this.)'];
            }
            $made[] = $message;
        }
        if ($made !== [] && end($made)['role'] === 'user') {
            $made[] = ['role' => 'assistant', 'content' => '(There was no answer to this.)'];
        }

        return $made;
    }

    /** An answer and its changes, as the model may see them now */
    private function said(array $message): string
    {
        if ($message['saw_rows'] && (! $this->sight['read_rows'] || $message['kept_version'] < $this->sight['kept_version'])) {
            return self::FORGOTTEN;
        }
        $notes = implode('', array_map(fn ($change) => "\n\n```sql\n{$change['sql']}\n```\n".self::outcome($change), $message['changes']));

        return trim($message['content'].$notes) ?: '(no text)';
    }

    /**
     * What became of a change. The person ran it with rights of their own, so its rows can hold secrets,
     * whatever they are called there: the model gets only their number, and reads for itself where it may.
     */
    private static function outcome(array $change): string
    {
        $about = "[Change \"{$change['title']}\"";
        $count = $change['result']['rowCount'] ?? 0;

        return $about.match ($change['status']) {
            'done' => ": the person ran it, it worked, and the last statement returned {$count} row".($count === 1 ? '' : 's').'. Only the person sees them]',
            'failed' => ': the person ran it and it '.(empty($change['result']['unsure']) ? 'failed, so nothing changed' : 'may or may not have worked').': '.Safe::clip(Safe::withoutKeys($change['result']['told'] ?? (empty($change['result']['unsure']) ? Plain::LEFT_OUT : $change['result']['error'])), 600).']',
            'dismissed' => ': the person dismissed it. It did not run.]', 'running' => ': it is running now.]', default => ': it waits for the person. It has not run.]',
        };
    }

    public function note(array $run, array $events): void {}

    public function called(array $run, string $model, int $step, int $number, string $name, array $arguments, string $said, bool $failed, int $took): void {}

    public function carry(array $session, Citations $cites): void {}

    public function cited(array $run, Citations $cites, array $cited): void {}

    public function wait(array $run, int $asked): string
    {
        return '';
    }

    public function waited(array $run): void {}

    public function decided(array $run): ?array
    {
        return ['approved' => false];
    }
}
