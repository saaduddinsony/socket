<?php

namespace Socket\Core\Realtime;

use Socket\Core\Project;
use Socket\Core\Support\Time;

/** Messages on their way to clients. A client's next short request, or the websocket server, picks them up. */
final class Outbox
{
    /** Messages nobody asked to keep are gone after this many seconds */
    public const KEEP = 60;

    /** Stored messages can be replayed for three days, as in the full edition */
    public const STORED = 259_200;

    public function __construct(private Project $project) {}

    public function message(string $topic, string $event, string $payload, bool $private, ?string $sender, bool $stored, ?int $ttl = null): int
    {
        $this->project->db->run($this->project->sql('insert into {realtime.messages} (uuid, topic, extension, payload, event, private, persisted, sender, inserted_at, updated_at, expires_at) values (?, ?, \'broadcast\', ?, ?, ?, ?, ?, ?, ?, ?)'), [
            \Socket\Core\Support\Uuid::v4(), $topic, $payload, $event, $private, $stored, $sender, Time::now(), Time::now(), Time::in($stored ? ($ttl ?? self::STORED) : self::KEEP),
        ]);

        return (int) $this->project->db->pdo->lastInsertId();
    }
}
