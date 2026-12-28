<?php

namespace Socket\Core\Auth;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Time;

/** Counts tries, so that passwords and codes cannot be guessed and mail cannot be sent without end. */
final class Limits
{
    public function __construct(private Project $project) {}

    private static function name(string $kind, string $who): string
    {
        return $kind.':'.hash('sha256', $who);
    }

    public function check(string $kind, string $who, int $most): void
    {
        $row = $this->project->db->one($this->project->sql('select hits, resets_at from {auth.attempts} where bucket = ?'), [self::name($kind, $who)]);
        if ($row !== null && $row['hits'] >= $most && ($wait = Time::unix($row['resets_at']) - time()) > 0) {
            throw new Fail(429, match ($kind) {
                'mail' => 'over_email_send_rate_limit', 'sms' => 'over_sms_send_rate_limit', default => 'over_request_rate_limit'
            }, 'Too many requests. Try again later.', headers: ['retry-after' => (string) $wait]);
        }
    }

    public function hit(string $kind, string $who, int $seconds): void
    {
        $name = self::name($kind, $who);
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        // Counting is not part of the request's own work, so it stays when that fails
        if ($db->exec($sql('update {auth.attempts} set hits = hits + 1 where bucket = ? and resets_at > ?'), [$name, Time::now()]) === 0) {
            $db->exec($sql('delete from {auth.attempts} where resets_at <= ?'), [Time::now()]);
            try {
                $db->run($sql('insert into {auth.attempts} (bucket, hits, resets_at) values (?, 1, ?)'), [$name, Time::in($seconds)]);
            } catch (\Socket\Core\Db\DbError) {
                $db->exec($sql('update {auth.attempts} set hits = hits + 1 where bucket = ?'), [$name]);
            }
        }
    }

    public function clear(string $kind, string $who): void
    {
        $this->project->db->run($this->project->sql('delete from {auth.attempts} where bucket = ?'), [self::name($kind, $who)]);
    }

    /** Codes, links and sessions whose time is long over */
    public static function tidy(Project $project): void
    {
        $sql = $project->sql(...);
        $db = $project->db;
        $db->exec($sql('delete from {auth.attempts} where resets_at < ?'), [Time::now()]);
        $db->exec($sql('delete from {auth.one_time_tokens} where expires_at < ?'), [Time::in(-86_400)]);
        $db->exec($sql('delete from {auth.flow_state} where expires_at < ?'), [Time::in(-86_400)]);
        $db->exec($sql('delete from {auth.sessions} where not_after is not null and not_after < ?'), [Time::in(-86_400)]);
        $db->exec($sql('delete from {auth.refresh_tokens} where revoked = ? and updated_at < ?'), [true, Time::in(-30 * 86_400)]);
    }
}
