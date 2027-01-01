<?php

namespace Socket\Core\Jobs;

use Socket\Core\Auth\Limits;
use Socket\Core\Backup\Backups;
use Socket\Core\Caller;
use Socket\Core\Functions\Store;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Realtime\Feed;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\Near;
use Socket\Core\Storage\Away;
use Socket\Core\Storage\Lifecycle;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Time;

/**
 * Does what is due: SQL jobs, scheduled functions, webhooks that wait, and tidying up.
 *
 * It is started by the host's cron once a minute, by a worker on a server that keeps one, or,
 * where neither is there, after an answer has gone out.
 */
final class Runner
{
    private const TRIES = 3;

    /** @param bool $patient whether nobody waits for this to end, as when the host's cron started it */
    public function __construct(private Project $project, private bool $patient = false) {}

    private function note(): string
    {
        return $this->project->path('jobs.ran');
    }

    /** Seconds since the jobs last ran, or null when they never did */
    public static function idle(Project $project): ?int
    {
        $time = @filemtime($project->path('jobs.ran'));

        return $time === false ? null : max(0, time() - $time);
    }

    /** After an answer: webhooks that were just asked for, and everything else when nobody looks after the clock */
    public static function after(Project $project): void
    {
        $idle = self::idle($project);
        if ($idle === null || $idle >= 60) {
            (new self($project, function_exists('fastcgi_finish_request') || function_exists('litespeed_finish_request')))->run();
        } elseif ($project->queued) {
            (new self($project))->send();
        }
        if ($project->studying) {
            // Somebody waits for documents. Where the answer cannot go out first, this must not keep them long.
            $early = function_exists('fastcgi_finish_request') || function_exists('litespeed_finish_request');
            $clock = @filemtime($project->path('jobs.cron'));
            self::study($project, $early ? 45 : ($clock === false || $clock < time() - 180 ? 6 : 0));
        }
        if ($project->copying) {
            self::copy($project, function_exists('fastcgi_finish_request') || function_exists('litespeed_finish_request') ? 30 : 4);
        }
    }

    /** Copies data from Stripe, for about so many seconds */
    private static function copy(Project $project, int $seconds): void
    {
        try {
            (new \Socket\Core\Stripe\Stripe($project))->tick($seconds);
        } catch (\Throwable $error) {
            $project->host?->log('stripe', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
        }
    }

    /** Reads documents, and puts them into knowledge bases, for about so many seconds */
    private static function study(Project $project, int $seconds): void
    {
        if ($seconds > 0) {
            try {
                (new \Socket\Core\Ai\Knowledge\Work($project))->tick($seconds);
            } catch (\Throwable $error) {
                $project->host?->log('ai', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            }
        }
    }

    /** @return bool false when the jobs run already */
    public function run(): bool
    {
        if (! $this->project->db->lock($this->project->config['prefix'].'jobs')) {
            return false;
        }
        try {
            clearstatcache(true, $this->note());
            @touch($this->note());
            foreach ([$this->sql(...), $this->functions(...), $this->send(...), $this->tidy(...)] as $part) {
                try {
                    $part();
                } catch (\Throwable $error) {
                    $this->project->host?->log('jobs', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
                }
            }
        } finally {
            $this->project->db->unlock($this->project->config['prefix'].'jobs');
        }
        if ($this->patient) {
            try {
                (new \Socket\Core\Ai\Flow\Flows($this->project, new \Socket\Core\Ai\Settings($this->project)))->tick(50);
            } catch (\Throwable $error) {
                $this->project->host?->log('ai', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            }
            self::study($this->project, 50);
            self::copy($this->project, 50);
            try {
                (new Away($this->project))->tick();
            } catch (\Throwable $error) {
                $this->project->host?->log('storage', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            }
            try {
                (new \Socket\Core\Auth\ThirdParty($this->project))->tick();
            } catch (\Throwable $error) {
                $this->project->host?->log('auth', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            }
            try {
                (new \Socket\Core\Dashboard\Signing($this->project))->tidy();
            } catch (\Throwable $error) {
                $this->project->host?->log('auth', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            }
            try {
                Near::tidy($this->project, microtime(true) + 10);
            } catch (\Throwable $error) {
                $this->project->host?->log('database', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            }
            try {
                (new Backups($this->project))->tick();
            } catch (\Throwable $error) {
                $this->project->host?->log('backups', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            }
        }

        return true;
    }

    /** Whether something with this line and this last run has a run to do */
    private static function due(string $line, ?string $last, string $made): bool
    {
        // After a long silence a job runs once, not once for each time that was missed
        return CronLine::due($line, Time::unix($last ?? $made) ?? 0, time());
    }

    private function sql(): void
    {
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        foreach ($db->all($sql('select * from {cron.job} where active = ? order by jobid'), [true]) as $job) {
            if ($job['last_run_at'] === null) {
                // A new job waits for its first time
                $db->run($sql('update {cron.job} set last_run_at = ? where jobid = ?'), [Time::now(), $job['jobid']]);

                continue;
            }
            if (! self::due($job['schedule'], $job['last_run_at'], $job['last_run_at'])) {
                continue;
            }
            $began = Time::now();
            $db->run($sql('update {cron.job} set last_run_at = ? where jobid = ?'), [$began, $job['jobid']]);
            try {
                $count = 0;
                $this->project->engine()->transaction(function () use ($job, &$count) {
                    foreach (Lexer::statements($job['command']) as $statement) {
                        $count = $this->project->engine()->run(Caller::service(), $statement)['count'];
                    }
                });
                [$status, $message] = ['succeeded', $count === 1 ? '1 row' : "{$count} rows"];
            } catch (\Throwable $error) {
                [$status, $message] = ['failed', 'ERROR: '.$error->getMessage()];
            }
            $db->run($sql('insert into {cron.job_run_details} (jobid, command, status, return_message, start_time, end_time) values (?, ?, ?, ?, ?, ?)'), [$job['jobid'], $job['command'], $status, $message, $began, Time::now()]);
        }
    }

    private function functions(): void
    {
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        $store = new Store($this->project);
        foreach ($db->all($sql('select * from {socket.function_schedules} where enabled = ?'), [true]) as $row) {
            if (! self::due($row['cron'], $row['last_run_at'], $row['created_at'])) {
                continue;
            }
            $db->run($sql('update {socket.function_schedules} set last_run_at = ? where id = ?'), [Time::now(), $row['id']]);
            $function = $store->row($row['slug']);
            if ($function === null) {
                continue;
            }
            $why = null;
            try {
                $reply = (new \Socket\Core\Functions\Runner($this->project))->call($function, new Request('POST', "/{$row['slug']}", '', ['authorization' => 'Bearer '.$this->project->config['service_key'], 'content-type' => 'application/json', 'x-socket-schedule' => $row['id']], $row['body'] ?? '{}'));
                if ($reply->body instanceof \Closure) {
                    ob_start();
                    ($reply->body)();
                    ob_end_clean();
                }
                $status = $reply->status;
            } catch (\Throwable $error) {
                [$status, $why] = [$error instanceof \Socket\Core\Fail ? $error->status : 500, mb_substr($error->getMessage(), 0, 500)];
            }
            $db->run($sql('update {socket.function_schedules} set last_status = ?, last_error = ? where id = ?'), [$status, $status >= 400 ? ($why ?? "It answered {$status}") : null, $row['id']]);
        }
    }

    /** Requests that triggers and SQL asked for */
    public function send(): void
    {
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        $until = time() + 40;
        while (time() < $until) {
            $row = $db->transaction(function () use ($db, $sql) {
                $row = $db->one($sql('select * from {net.http_request_queue} where taken_at is null or taken_at < ? order by id limit 1 for update skip locked'), [Time::in(-120)]);
                if ($row !== null) {
                    $db->run($sql('update {net.http_request_queue} set taken_at = ?, tries = tries + 1 where id = ?'), [Time::now(), $row['id']]);
                }

                return $row;
            });
            if ($row === null) {
                return;
            }
            $headers = [];
            foreach ((array) json_decode($row['headers'] ?? '{}', true) as $name => $value) {
                $headers[(string) $name] = is_scalar($value) ? (string) $value : (string) json_encode($value);
            }
            $answer = Outside::request($row['method'], $row['url'], $headers, $row['body'], min(30_000, max(500, (int) $row['timeout_milliseconds'])), 5_000_000, $this->project->url());
            if ($answer['status'] === 0 && ! isset($answer['refused']) && (int) $row['tries'] + 1 < self::TRIES) {
                // It stays in the queue, and is taken again in two minutes
                continue;
            }
            $db->transaction(function () use ($db, $sql, $row, $answer) {
                $db->run($sql('delete from {net._http_response} where id = ?'), [$row['id']]);
                $db->run($sql('insert into {net._http_response} (id, status_code, content_type, headers, content, timed_out, error_msg, created) values (?, ?, ?, ?, ?, ?, ?, ?)'), [
                    $row['id'], $answer['status'] ?: null, $answer['headers']['content-type'] ?? null, json_encode((object) $answer['headers']), mb_scrub(substr($answer['body'], 0, 1_000_000)), str_contains(strtolower($answer['error'] ?? ''), 'timed out'), $answer['error'] ?? null, Time::now(),
                ]);
                $db->run($sql('delete from {net.http_request_queue} where id = ?'), [$row['id']]);
            });
        }
    }

    private function tidy(): void
    {
        (new Feed($this->project))->tidy();
        $note = $this->project->path('tidied');
        if ((int) @filemtime($note) > time() - 3600) {
            return;
        }
        @touch($note);
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        (new Lifecycle($this->project))->run();
        (new Store($this->project))->tidy();
        $db->exec($sql('delete from {cron.job_run_details} where start_time < ?'), [Time::in(-7 * 86_400)]);
        $db->exec($sql('delete from {net._http_response} where created < ?'), [Time::in(-6 * 3600)]);
        $db->exec($sql('delete from {socket.logs} where created_at < ?'), [Time::in(-14 * 86_400)]);
        $db->exec($sql('delete from {socket.traffic} where at < ?'), [Time::in(-8 * 86_400)]);
        (new \Socket\Core\Dashboard\Audit($this->project))->tidy();
        Limits::tidy($this->project);
    }
}
