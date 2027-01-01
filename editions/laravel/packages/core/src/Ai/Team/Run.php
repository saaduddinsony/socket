<?php

namespace Socket\Core\Ai\Team;

use Socket\Core\Ai\Citations;
use Socket\Core\Ai\Keys;
use Socket\Core\Ai\Runner;
use Socket\Core\Ai\Settings;
use Socket\Core\Ai\Stopped;
use Socket\Core\Ai\Tools;
use Socket\Core\Project;

/** Lets a team answer: a model that hands work to agents, or agents that work one after the other */
final class Run
{
    /** How the names of the tools begin that hand work to a member */
    public const HANDS = 'delegate_to_';

    private const TOLD = "You lead a team and answer for all of it. Each delegate_to_ tool hands a task to one member, who works on it alone and gives you the result. A member sees nothing but the task you write, so put everything into it that it needs to know. Hand a part to the member whose role fits, answer yourself where nobody is needed, and do not repeat work that is done. At the end, write one complete answer for the person who asked. They do not see what the members said.";

    private const JOINED = 'Several agents have worked on the same request, each without knowing of the others. Put their results together into one complete answer for the person who asked, without repeating things, and say so where they contradict each other.';

    private Runner $lead;

    /** Who is at work, which every event of theirs says @var array{agent_id?:string,agent_name?:string,run_id?:string} */
    private array $who = [];

    private ?Citations $cites = null;

    /** @param list<array{row:array,agent:array,config:array}> $members in order */
    public function __construct(private Project $project, private Settings $settings, private Keys $keys, private array $team, private array $members, private array $tools, private array $hooks)
    {
        $this->lead = new Runner($project, $settings, $keys, new Ledger($project));
    }

    /** @param list<array> $bases knowledge bases for this run, with the ids of those who may look into them */
    public function prepare(array $body, array $bases, Ledger $ledger): array
    {
        $settings = json_decode($this->team['settings'] ?? '{}', true) ?: [];
        $own = ! empty($settings['orchestrator_config']) ? $settings['orchestrator_config'] : (json_decode($this->team['orchestrator_config'] ?? '{}', true) ?: []);
        $own = is_array($own) ? $own : [];
        $text = fn (mixed $value) => is_string($value) && trim($value) !== '' ? trim($value) : null;
        $joined = $this->team['strategy'] === 'parallel';
        // That of the supervisor goes before what is said for the whole team
        $agent = [
            'id' => $this->team['id'], 'name' => $this->team['name'], 'model' => $text($own['model'] ?? null) ?? $text($settings['model'] ?? null) ?? 'gpt-5.4',
            'system_prompt' => trim(($joined ? self::JOINED : self::TOLD)."\n\n".($text($own['additional_instructions'] ?? null) ?? '')),
            'settings' => json_encode(array_filter(array_intersect_key($own, ['reasoning_effort' => 1, 'temperature' => 1, 'max_tokens' => 1, 'fallback_model' => 1]), fn ($one) => $one !== null && $one !== '') + $settings + ['timeout_seconds' => 1800]),
        ];
        // The members' models are asked for before anything starts, or a missing key would show in the middle of the work
        $this->team['strategy'] === 'sequential' && $agent['model'] = $this->members[0]['agent']['model'] ?? $agent['model'];
        $body = array_intersect_key($body, ['message' => 1, 'session_id' => 1, 'provider_keys' => 1, 'citations_enabled' => 1]);
        $job = $this->lead->prepare($agent, $body, true, [], function (array $job) use ($body, $ledger) {
            foreach ($this->members as ['agent' => $member]) {
                $this->keys->for(trim((string) ($member['model'] ?: $this->settings->get('AGENT_DEFAULT_MODEL'))), $job['keys']);
            }
            [$session, $new] = $ledger->open($this->team['id'], $body['session_id'] ?? null);

            return ['session' => $session, 'new' => $new, 'run' => $ledger->begin($session, $this->team, $job['model'], $job['message'], isset($job['options']['effort']))];
        });
        $this->cites = $job['given']['cites'] ? new Citations($this->project, fn (array $event) => $this->lead->pass($event + $this->who, true)) : null;
        $job = ['cites' => $this->cites, 'last' => true, 'hooks' => $this->hooks, 'bases' => $bases] + $job;
        $job['equip'] = $this->team['strategy'] === 'supervisor' ? fn (Tools $tools) => $this->equip($tools, $job) : fn () => null;
        if ($this->team['strategy'] !== 'supervisor') {
            $job['first'] = $joined ? fn (array &$made) => $this->all($job) : fn (array &$made) => $this->each($job, $made);
        }

        return $job;
    }

    /** @param \Closure(?array):void $send */
    public function run(array $job, \Closure $send): array
    {
        return $this->lead->run($job, $send);
    }

    private function equip(Tools $tools, array $job): void
    {
        foreach ($this->members as $member) {
            $role = trim((string) $member['row']['role_description']);
            $tools->give(self::HANDS.$member['agent']['name'], "Hands a task to {$member['agent']['name']}, a member of your team, and gives you the result.".($role === '' ? '' : " Role: {$role}"),
                ['type' => 'object', 'properties' => ['task' => ['type' => 'string', 'description' => 'What to do, with everything that is needed to do it']], 'required' => ['task']],
                function (array $arguments) use ($member, $job) {
                    $task = $arguments['task'] ?? null;
                    if (! is_string($task) || trim($task) === '') {
                        return 'Error: task is required';
                    }
                    $done = $this->work($member, $task, $job);

                    return $done['error'] === null ? ($done['content'] !== '' ? $done['content'] : 'It is done. There was nothing to say about it.') : "Error: {$member['agent']['name']} could not finish. {$done['error']}";
                });
        }
        foreach ($this->tools as $row) {
            $tools->one($row);
        }
    }

    /** One after the other, and each goes on from what the one before made */
    private function each(array $job, array &$made): ?string
    {
        $task = $job['message'];
        foreach ($this->members as $at => $member) {
            $done = $this->work($member, $task, $job);
            $made['steps'] = $at + 1;
            if ($done['error'] !== null) {
                throw new Stopped("{$member['agent']['name']} could not finish. {$done['error']}");
            }
            $made['content'] = $task = $done['content'];
            if (trim($task) === '') {
                throw new Stopped("{$member['agent']['name']} gave no answer that the next one could go on from");
            }
        }

        return null;
    }

    /** Each on the same request. A page of a host does one thing at a time, so they take turns, and none learns of another. */
    private function all(array $job): string
    {
        $results = [];
        $failed = 0;
        foreach ($this->members as $member) {
            $done = $this->work($member, $job['message'], $job);
            $failed += $done['error'] === null ? 0 : 1;
            $results[] = "## {$member['agent']['name']}\n".($done['error'] === null ? $done['content'] : "(This agent could not finish. {$done['error']})");
        }
        $failed < count($results) || throw new Stopped('None of the agents could finish. '.$done['error']);

        return "{$job['message']}\n\n# What the agents found\n\n".implode("\n\n", $results);
    }

    /** @return array what the run of one member came to */
    private function work(array $member, string $task, array $job): array
    {
        $left = $this->lead->left();
        if ($left <= 1) {
            throw new Stopped('The run took longer than it may');
        }
        ['agent' => $agent, 'config' => $config] = $member;
        $settings = json_decode($agent['settings'] ?? '{}', true) ?: [];
        $steps = $config['max_steps'] ?? $settings['max_steps'] ?? null;
        // What the team says about a member goes before what the agent says itself
        $agent['settings'] = json_encode(['max_steps' => is_numeric($steps) && $steps > 0 ? (int) $steps : 10] + $settings);
        $runner = new Runner($this->project, $this->settings, $this->keys);
        $own = $runner->prepare($agent, ['message' => $task, 'provider_keys' => $job['keys']], true, ['team' => $job['run']['id']]);
        $own['seconds'] = (int) max(1, min($own['seconds'], $left));
        $own['given']['runtime'] = array_values(array_map(fn ($one) => $one['base'], array_filter($job['bases'], fn ($one) => $one['agents'] === null || in_array($agent['id'], $one['agents'], true))));
        $own['cites'] = $this->cites;
        $own['above'] = fn () => $this->lead->meanwhile();
        $this->who = ['agent_id' => $agent['id'], 'agent_name' => $agent['name'], 'run_id' => $own['run']['run_id']];
        $this->lead->pass(['type' => 'delegation_started', 'agent' => $agent['name']] + $this->who + ['task' => mb_substr($task, 0, 2000)], true);
        try {
            $done = $runner->run($own, function (?array $event) {
                // How the member's own run begins and ends is what the two events around it say
                if ($event !== null && ! in_array($event['type'], ['chunk', 'complete', 'error', 'start'], true)) {
                    $this->lead->pass(array_diff_key($event, ['event' => 1]) + $this->who, ! str_ends_with($event['type'], '_delta'));
                }
            });
        } finally {
            $who = $this->who;
            $this->who = [];
            $this->lead->waited($runner->waited);
        }
        $this->lead->pass(['type' => 'delegation_completed', 'agent' => $agent['name']] + $who + ['status' => $done['status'], 'steps' => $done['steps'], 'usage' => $done['usage']] + ($done['error'] === null ? [] : ['error' => $done['error']]), true);

        return $done;
    }
}
