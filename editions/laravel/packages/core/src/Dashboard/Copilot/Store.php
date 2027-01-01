<?php

namespace Socket\Core\Dashboard\Copilot;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * The chats of Project Copilot, the changes it proposed, and its settings. A chat belongs to one member
 * of the dashboard. Its text can hold rows of the project, so it is sealed: SQL reaches these tables, but
 * not what they say. They are part of no backup and of no branch.
 */
final class Store
{
    private const UNREADABLE = '(This text cannot be opened any more.)';

    /** Socket was stopped while a change ran, when nobody wrote down how it ended after so many seconds */
    private const LOST = 900;

    /** An answer whose server says nothing for so long has lost its server */
    public const GONE = 90;

    private Own $own;

    public function __construct(private Project $project, private string $member)
    {
        $this->own = new Own($project);
    }

    private function open(string $text, string $for): ?string
    {
        return Seal::open($this->project, "copilot {$for}", $text);
    }

    private function seal(string $text, string $for): string
    {
        return Seal::close($this->project, "copilot {$for}", $text);
    }

    // ------------------------------------------------------------------ chats

    /** The chat of this person. There is one at a time. */
    public function current(): array
    {
        $row = $this->project->db->one($this->project->sql('select * from {socket.copilot_sessions} where member = ? order by updated_at desc, id limit 1'), [$this->member]);
        if ($row === null) {
            $this->own->insert('socket.copilot_sessions', $row = ['id' => Uuid::v4(), 'member' => $this->member, 'created_at' => $now = Time::now(), 'updated_at' => $now]);
        }

        return ['id' => $row['id'], 'created_at' => Time::json($row['created_at']), 'updated_at' => Time::json($row['updated_at'])];
    }

    /** Refuses the chat of somebody else as if it did not exist */
    public function mine(string $id): string
    {
        $id = Uuid::normal($id);
        if ($id === null || $this->own->one('socket.copilot_sessions', ['id' => $id, 'member' => $this->member]) === null) {
            throw new Fail(404, 'no_session', 'This chat does not exist any more.');
        }

        return $id;
    }

    public function delete(string $session): void
    {
        $this->own->delete('socket.copilot_sessions', ['id' => $session]);
    }

    /** One answer at a time */
    public function take(string $session): void
    {
        $taken = $this->project->db->exec($this->project->sql('update {socket.copilot_sessions} set busy_until = ?, updated_at = ? where id = ? and (busy_until is null or busy_until < ?)'), [Time::in(self::GONE), $now = Time::now(), $session, $now]);
        if ($taken !== 1) {
            throw new Fail(409, 'busy', 'Copilot is still answering in another window.');
        }
    }

    /** @return bool false when the chat was deleted */
    public function alive(string $session): bool
    {
        return $this->project->db->exec($this->project->sql('update {socket.copilot_sessions} set busy_until = ? where id = ?'), [Time::in(self::GONE), $session]) > 0;
    }

    public function free(string $session): void
    {
        $this->project->db->run($this->project->sql('update {socket.copilot_sessions} set busy_until = null, updated_at = ? where id = ?'), [Time::now(), $session]);
    }

    /** @return list<array> with what became of the changes in them */
    public function messages(string $session): array
    {
        $changes = [];
        foreach ($this->own->all('socket.copilot_changes', ['session_id' => $session], 'created_at, id') as $row) {
            $changes[$row['message_id']][] = $this->change($row);
        }

        return array_map(fn ($row) => [
            'id' => $row['id'], 'session_id' => $row['session_id'], 'role' => $row['role'], 'content' => $this->open($row['content'], $row['id']) ?? self::UNREADABLE,
            'guide_event' => $row['guide'] === null ? null : ['sequence_id' => $row['guide']], 'created_at' => Time::json($row['created_at']), 'changes' => $changes[$row['id']] ?? [],
            'saw_rows' => (bool) $row['saw_rows'], 'kept_version' => (int) $row['kept_version'],
        ], $this->own->all('socket.copilot_messages', ['session_id' => $session], 'created_at, id'));
    }

    /** Nothing is kept when the chat was deleted meanwhile */
    public function say(string $session, string $id, string $role, string $content, array $more = []): void
    {
        $this->project->db->transaction(function () use ($session, $id, $role, $content, $more) {
            if ($this->own->one('socket.copilot_sessions', ['id' => $session]) !== null) {
                $this->own->insert('socket.copilot_messages', ['id' => $id, 'session_id' => $session, 'role' => $role, 'content' => $this->seal($content, $id), 'created_at' => Time::now()] + $more);
            }
        });
    }

    // ------------------------------------------------------------------ changes

    private function change(array $row): array
    {
        $parse = fn (?string $text, string $for) => $text === null ? null : json_decode((string) $this->open($text, $for), true);
        $proposal = $parse($row['proposal'], $row['id']);
        $result = $parse($row['result'], "{$row['id']} result");
        $lost = $row['status'] === 'running' && Time::unix($row['decided_at']) < time() - self::LOST;

        return [
            'id' => $row['id'], 'message_id' => $row['message_id'], 'title' => $proposal['title'] ?? self::UNREADABLE, 'explanation' => $proposal['explanation'] ?? '', 'sql' => $proposal['sql'] ?? '',
            'removes' => (bool) $row['removes'], 'status' => $lost ? 'failed' : $row['status'],
            'result' => $lost ? ['error' => 'Socket stopped before the answer came. Look in the database whether it ran before you try again.', 'unsure' => true] : $result,
            'created_at' => Time::json($row['created_at']), 'decided_at' => $row['decided_at'] === null ? null : Time::json($row['decided_at']),
        ];
    }

    /** @param array{title:string,explanation:string,sql:string} $proposal */
    public function propose(string $session, string $message, array $proposal, bool $removes): array
    {
        $id = Uuid::v4();
        $this->own->insert('socket.copilot_changes', ['id' => $id, 'session_id' => $session, 'message_id' => $message, 'member' => $this->member, 'proposal' => $this->seal(Safe::json($proposal), $id), 'removes' => $removes, 'status' => 'waiting', 'created_at' => Time::now()]);

        return $this->change($this->own->one('socket.copilot_changes', ['id' => $id]));
    }

    /**
     * Takes a change that waits, for running or dismissing it. Only one press can get it, so a change runs
     * once, however often and from however many windows the button is pressed.
     */
    public function decide(string $id, string $status): array
    {
        $id = Uuid::normal($id);
        $taken = $id === null ? 0 : $this->project->db->exec($this->project->sql("update {socket.copilot_changes} set status = ?, decided_at = ? where id = ? and member = ? and status = 'waiting'"), [$status, Time::now(), $id, $this->member]);
        if ($taken !== 1) {
            throw new Fail(409, 'not_waiting', 'This change was already decided, or is gone.');
        }
        $change = $this->change($this->own->one('socket.copilot_changes', ['id' => $id]));
        if ($change['sql'] === '') {
            throw new Fail(409, 'unreadable', 'This change cannot be opened any more. Ask again.');
        }

        return $change;
    }

    public function finish(string $id, array $result): array
    {
        $this->own->update('socket.copilot_changes', ['id' => $id], ['status' => isset($result['error']) ? 'failed' : 'done', 'result' => $this->seal(Safe::json($result), "{$id} result")]);
        $row = $this->own->one('socket.copilot_changes', ['id' => $id]);
        if ($row === null) {
            throw new Fail(404, 'no_session', 'It ran, and this chat was deleted meanwhile.');
        }

        return $this->change($row);
    }

    // ------------------------------------------------------------------ settings

    /** @return array{model:string,read_rows:bool,kept_columns:list<array{schema:string,table:string,column:string}>,kept_version:int} */
    public function settings(): array
    {
        return self::plain($this->own->one('socket.copilot_settings', ['id' => 1]));
    }

    private static function plain(?array $row): array
    {
        $kept = json_decode($row['kept_columns'] ?? '[]', true);
        // MySQL gives the parts of a JSON object back in an order of its own
        $kept = array_map(fn ($one) => ['schema' => (string) $one['schema'], 'table' => (string) $one['table'], 'column' => (string) $one['column']], is_array($kept) ? $kept : []);

        return ['model' => $row['model'] ?? 'auto', 'read_rows' => (bool) ($row['read_rows'] ?? false), 'kept_columns' => $kept, 'kept_version' => (int) ($row['kept_version'] ?? 0)];
    }

    /** @param \Closure(array):array $change gives what is new, from what is there */
    public function set(\Closure $change): array
    {
        $this->project->db->run($this->project->sql($this->project->db->mysql ? "insert ignore into {socket.copilot_settings} (id, kept_columns, updated_at) values (1, '[]', ?)" : "insert into {socket.copilot_settings} (id, kept_columns, updated_at) values (1, '[]', ?) on conflict do nothing"), [Time::now()]);

        return $this->project->db->transaction(function () use ($change) {
            $now = self::plain($this->project->db->one($this->project->sql('select * from {socket.copilot_settings} where id = 1 for update')));
            $new = $change($now) + $now;
            $this->own->update('socket.copilot_settings', ['id' => 1], ['kept_columns' => Safe::json($new['kept_columns']), 'updated_at' => Time::now()] + $new);

            return $new;
        });
    }
}
