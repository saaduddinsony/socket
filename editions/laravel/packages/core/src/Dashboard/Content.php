<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Project;

/**
 * Whose the saved queries and reports are. What is shared, every member of the team sees. What is private, only its owner
 * does, whatever role somebody else has. What belongs to nobody in the team any more is the server owner's to look after:
 * else nobody would ever see it again.
 */
final class Content
{
    /** @var array<string,string> id => user name */
    private array $members;

    public function __construct(private Project $project)
    {
        $this->members = $project->host?->members() ?? [];
    }

    /** A user name can change, and somebody else can take it. So the column holds the id. */
    public static function owner(Who $who): string
    {
        return "id:{$who->id}";
    }

    private function has(?string $owner): bool
    {
        return str_starts_with((string) $owner, 'id:') && isset($this->members[substr($owner, 3)]);
    }

    public function isTheirs(array $row, Who $who): bool
    {
        return $row['owner'] === self::owner($who) || ($who->isServerLogin && ! $this->has($row['owner']));
    }

    public function mayRead(array $row, Who $who): bool
    {
        return $row['visibility'] === 'project' || $this->isTheirs($row, $who);
    }

    public function name(array $row): string
    {
        return $this->has($row['owner']) ? $this->members[substr($row['owner'], 3)] : 'a former member';
    }

    /** Until package 36 the user name stood there. Also in a backup from before. */
    public function claim(): void
    {
        $ids = array_change_key_case(array_flip($this->members));
        $table = $this->project->table('socket.content');
        foreach ($this->project->db->column("select distinct owner from {$table} where owner is not null") as $owner) {
            $id = str_starts_with($owner, 'id:') ? null : $ids[strtolower($owner)] ?? null;
            $id === null || $this->project->db->run("update {$table} set owner = ? where owner = ?", ["id:{$id}", $owner]);
        }
    }
}
