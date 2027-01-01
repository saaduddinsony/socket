<?php

namespace Socket\Core\Ai\Flow;

use Socket\Core\Ai\Keys;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Sealed;
use Socket\Core\Ai\Sessions;
use Socket\Core\Ai\Settings;
use Socket\Core\Ai\Stopped;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Net;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * Runs a workflow once. Each block waits for those before it, and runs when at least one way leads to it.
 * What it said is written down at once, so that a host that ends the work in the middle leaves a trace.
 */
final class Run
{
    /** What of a block's output is kept, and more is cut */
    private const KEPT = 1_000_000;

    /** Names of headers and fields that carry keys */
    private const SECRET = '/auth|secret|token|password|cookie|api.?key|^key$|signature/i';

    private Own $own;

    /** @var ?\Closure(array):void */
    private ?\Closure $send = null;

    private string $id = '';

    private string $workflow = '';

    private float $marked = 0;

    private Outputs $outputs;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
    }

    /**
     * @param  array  $workflow  the row of ai.workflows
     * @param  list<array>  $blocks  with id, type, name, config and enabled
     * @param  list<array>  $edges  with source, target, sourceHandle and condition
     * @return array{execution_id:string,status:string,output:mixed,block_outputs:object,block_logs:list<array>,error:?string,timeout:bool}
     */
    public function go(array $workflow, array $blocks, array $edges, array $given, int $seconds, ?\Closure $send = null): array
    {
        $this->send = $send;
        $this->id = Uuid::v4();
        $this->workflow = $workflow['id'];
        $until = microtime(true) + $seconds;
        if ($this->project->db->mysql) {
            $this->project->db->raw('set session wait_timeout = 7200');
        }
        $begins = array_filter($blocks, fn ($block) => in_array($block['type'], ['starter', 'webhook'], true)) !== [];
        $now = Time::now();
        $this->own->insert('ai.workflow_executions', ['id' => $this->id, 'workflow_id' => $workflow['id'], 'status' => 'running', 'input' => $begins ? $this->kept((object) $given) : null, 'alive_at' => $now, 'started_at' => $now, 'created_at' => $now]);
        $variables = (json_decode($workflow['variables'] ?? '{}', true) ?: []);
        foreach ($blocks as $block) {
            $variables = $block['type'] === 'starter' ? $given + self::usual($block['config']) + $variables : $variables;
        }
        $this->outputs = new Outputs($blocks, $given + $variables);
        $before = Net::$meanwhile;
        Net::$meanwhile = $this->alive(...);
        $logs = [];
        $error = null;
        $late = false;
        try {
            $error = $this->all($blocks, $edges, $given, $until, $logs);
        } catch (Stopped $stopped) {
            [$error, $late] = [$stopped->getMessage(), microtime(true) >= $until];
        } finally {
            Net::$meanwhile = $before;
        }
        $output = null;
        foreach ($blocks as $block) {
            if ($block['type'] === 'response' && isset($this->outputs->all[$block['id']])) {
                $output = Outputs::main($this->outputs->all[$block['id']]);
                break;
            }
        }
        $status = $error === null ? 'completed' : 'failed';
        $there = $this->own->update('ai.workflow_executions', ['id' => $this->id], ['status' => $status, 'output' => $this->kept($output), 'block_outputs' => $this->kept((object) $this->outputs->all), 'error' => $error, 'completed_at' => Time::now(), 'alive_at' => Time::now()]);
        $there === 0 && $error = 'The workflow was deleted while it ran';

        return ['execution_id' => $this->id, 'status' => $error === null ? 'completed' : 'failed', 'output' => $output, 'block_outputs' => (object) $this->outputs->all, 'block_logs' => $logs, 'error' => $error, 'timeout' => $late];
    }

    /** The values that the starter names */
    private static function usual(array $config): array
    {
        $input = $config['input'] ?? [];
        $input = is_string($input) ? json_decode($input, true) : $input;

        return is_array($input) ? $input : [];
    }

    /** @return ?string the first failure that nothing took care of */
    private function all(array $blocks, array $edges, array $given, float $until, array &$logs): ?string
    {
        $byId = array_column($blocks, null, 'id');
        $into = $from = [];
        foreach ($edges as $edge) {
            if (isset($byId[$edge['source']], $byId[$edge['target']])) {
                $into[$edge['target']][] = $edge;
                $from[$edge['source']][] = $edge;
            }
        }
        $wait = array_map(fn ($id) => count($into[$id] ?? []), array_combine(array_keys($byId), array_keys($byId)));
        $ready = array_keys(array_filter($wait, fn ($count) => $count === 0));
        $work = new Blocks($this->project, $this->settings, new Keys($this->project), $this->outputs, $this->id, $this->workflow);
        $failures = [];
        $done = 0;
        while ($ready !== []) {
            $block = $byId[array_shift($ready)];
            $done++;
            $id = $block['id'];
            $live = array_filter($into[$id] ?? [], fn ($edge) => $this->leads($edge, $byId[$edge['source']], $block));
            if (! $block['enabled'] || (isset($into[$id]) && $live === [])) {
                $this->outputs->passed[$id] = true;
            } else {
                if (microtime(true) >= $until) {
                    throw new Stopped('The workflow took longer than it may');
                }
                // Whoever deletes the workflow ends its run
                $this->alive(true);
                $why = $this->one($work, $block, array_column($live, 'source'), $given, $until, $logs);
                if ($why !== null) {
                    $asked = array_filter($from[$id] ?? [], fn ($edge) => $byId[$edge['target']]['type'] === 'condition' && $byId[$edge['target']]['enabled']);
                    $asked === [] && $failures[] = ($block['name'] !== '' ? $block['name'] : $id).": {$why}";
                }
            }
            foreach ($from[$id] ?? [] as $edge) {
                if (--$wait[$edge['target']] === 0) {
                    $ready[] = $edge['target'];
                }
            }
        }
        if ($done < count($byId)) {
            $left = array_filter($byId, fn ($block) => $wait[$block['id']] > 0);
            $failures[] = 'These blocks wait for each other in a circle: '.implode(', ', array_slice(array_map(fn ($block) => $block['name'] !== '' ? $block['name'] : $block['id'], array_values($left)), 0, 10));
        }

        return $failures[0] ?? null;
    }

    /** Whether the run goes along this line */
    private function leads(array $edge, array $source, array $target): bool
    {
        $said = $this->outputs->all[$edge['source']] ?? null;
        if ($said === null) {
            return false;
        }
        if (isset($said['error'])) {
            // Only a condition can ask what went wrong
            return $target['type'] === 'condition';
        }
        if ($source['type'] !== 'condition') {
            return true;
        }
        $way = $edge['condition'] ?? $edge['sourceHandle'] ?? 'output';

        return $way === '' || $way === 'output' || $way === $said['route'];
    }

    /** @param list<string> $before the blocks that led here @return ?string what went wrong */
    private function one(Blocks $work, array $block, array $before, array $given, float $until, array &$logs): ?string
    {
        $about = ['block_id' => $block['id'], 'block_type' => $block['type']];
        $this->tell(['type' => 'block_start'] + $about);
        $start = microtime(true);
        $why = null;
        try {
            $said = $work->run($block, array_values(array_unique($before)), $given, $until, fn (string $piece) => $this->tell(['type' => 'block_chunk', 'chunk' => $piece] + $about));
        } catch (Failed $failed) {
            $said = ['error' => $why = $failed->getMessage()] + $failed->said + ['output' => null];
        } catch (Fail|LlmError $error) {
            $said = ['error' => $why = $error->getMessage(), 'output' => null];
        } catch (Stopped $stopped) {
            throw $stopped;
        } catch (\Throwable $error) {
            $this->project->host?->log('ai', 'error', "A block of the workflow run {$this->id} failed: {$error->getMessage()}", ['at' => basename($error->getFile()).':'.$error->getLine()]);
            $said = ['error' => $why = 'Something went wrong in Socket. The project\'s logs say what.', 'output' => null];
        }
        $took = round((microtime(true) - $start) * 1000, 1);
        $run = $said['_run'] ?? null;
        unset($said['_run']);
        $this->outputs->all[$block['id']] = $said;
        $seen = $before === [] ? null : (object) array_intersect_key($this->outputs->all, array_flip($before));
        $usage = $block['type'] === 'agent' && is_array($said['usage'] ?? null) ? $said['usage'] : [];
        $log = ['block_id' => $block['id'], 'block_type' => $block['type'], 'block_name' => $block['name'], 'status' => $why === null ? 'success' : 'error', 'duration_ms' => $took, 'output' => $said, 'input' => $seen, 'error' => $why, 'execution_order' => count($logs), 'agent_run_id' => $run];
        $this->own->insert('ai.workflow_block_logs', [
            'id' => Uuid::v4(), 'execution_id' => $this->id, 'input' => $this->kept($seen), 'output' => $this->kept($said), 'config_snapshot' => Sessions::json((object) self::plain($block['config'])), 'model' => $block['type'] === 'agent' ? $said['model'] ?? null : null,
            'prompt_tokens' => $usage['prompt_tokens'] ?? null, 'completion_tokens' => $usage['completion_tokens'] ?? null, 'reasoning_tokens' => $usage['reasoning_tokens'] ?? null, 'total_tokens' => $usage['total_tokens'] ?? null, 'created_at' => Time::now(),
        ] + $log);
        $logs[] = $log + ['config' => $snapshot = (object) self::plain($block['config']), 'config_snapshot' => $snapshot];
        $this->tell(['type' => $why === null ? 'block_complete' : 'block_error', 'data' => $said, 'duration_ms' => $took] + $about);

        return $why;
    }

    /** Settings of a block as the list of runs shows them: the keys in them stay where they are set */
    public static function plain(array $config): array
    {
        $made = [];
        foreach ($config as $name => $value) {
            if (is_array($value)) {
                $cells = $value['cells'] ?? null;
                $made[$name] = is_array($cells) && is_string($cells['Key'] ?? null) && preg_match(self::SECRET, $cells['Key']) ? ['cells' => ['Value' => '***'] + $cells] : self::plain($value);
            } else {
                $made[$name] = Sealed::is($value) || (is_string($name) && is_string($value) && $value !== '' && preg_match(self::SECRET, $name)) ? '***' : $value;
            }
        }

        return $made;
    }

    private function kept(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        $text = Sessions::json($value);

        return strlen($text) <= self::KEPT ? $text : Sessions::json(['_truncated' => true, 'preview' => mb_strcut($text, 0, 20_000)]);
    }

    private function tell(array $event): void
    {
        $this->send === null || ($this->send)($event);
    }

    private function alive(bool $sure = false): bool
    {
        $now = microtime(true);
        if ($sure || $now - $this->marked > 12) {
            $this->marked = $now;
            $this->send === null || ($this->send)(null);
            if ($this->project->db->exec($this->project->sql('update {ai.workflow_executions} set alive_at = ? where id = ?'), [Time::now(), $this->id]) === 0) {
                throw new Stopped('The workflow was deleted while it ran');
            }
        }

        return true;
    }
}
