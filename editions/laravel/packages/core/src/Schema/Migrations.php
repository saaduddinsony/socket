<?php

namespace Socket\Core\Schema;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;

/** The migrations of a project: SQL that was run once, under a number and a name. */
final class Migrations
{
    public function __construct(private Project $project) {}

    /** @return list<array{version:string,name:string}> */
    public function all(): array
    {
        return array_map(fn ($row) => ['version' => $row['version'], 'name' => (string) $row['name']], $this->project->db->all($this->project->sql('select version, name from {supabase_migrations.schema_migrations} order by version')));
    }

    /** One of them with its SQL @return ?array{version:string,name:string,statements:list<string>} */
    public function find(string $version): ?array
    {
        // Only the number that stands in the list, so nothing else ever reaches the query
        if (! preg_match('/^\d{1,32}$/D', $version)) {
            return null;
        }
        $db = $this->project->db;
        $row = $db->all($this->project->sql('select version, name, '.($db->mysql ? 'statements' : 'to_json(statements)').' as statements from {supabase_migrations.schema_migrations} where version = ?'), [$version])[0] ?? null;

        return $row === null ? null : ['version' => $row['version'], 'name' => (string) $row['name'], 'statements' => Json::arrays($row['statements'])];
    }

    /** Runs it, all or nothing, and notes it. @return string its version */
    public function apply(string $sql, string $name = ''): string
    {
        $db = $this->project->db;
        $lock = $this->project->config['prefix'].'migrations';
        if (! $db->lock($lock)) {
            throw new Fail(409, 'busy', 'Another migration is running. Try again in a moment.');
        }
        try {
            $last = (string) $db->value($this->project->sql('select max(version) from {supabase_migrations.schema_migrations}'));
            $version = gmdate('YmdHis');
            if (ctype_digit($last) && strlen($last) === 14 && $last >= $version) {
                $version = (string) ((int) $last + 1);
            }
            $this->project->engine()->script($sql);
            $db->run($this->project->sql('insert into {supabase_migrations.schema_migrations} (version, statements, name) values (?, ?, ?)'), [$version, $db->mysql ? Json::encode([$sql]) : '{"'.addcslashes($sql, '"\\').'"}', $name]);
        } finally {
            $db->unlock($lock);
        }

        return $version;
    }
}
