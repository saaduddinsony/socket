<?php

namespace Socket\Core\Schema;

use Socket\Core\Engine\PostgresScript;
use Socket\Core\Project;
use Socket\Core\Sql\SqlError;

/** Socket's own tables: made once, and brought up to date by every new version. Nothing is ever dropped here. */
final class Setup
{
    /** @return array<int,string> the steps in the order they run */
    public static function steps(): array
    {
        $text = \Socket\Core\Support\Resource::text('system.sql');
        $parts = preg_split('/^-- step (\d+)$/m', $text, -1, PREG_SPLIT_DELIM_CAPTURE);
        $steps = [];
        for ($index = 1; $index < count($parts); $index += 2) {
            $steps[(int) $parts[$index]] = preg_replace('/^\s*--.*$/m', '', $parts[$index + 1]);
        }
        ksort($steps);

        return $steps;
    }

    /**
     * What a step does only where nothing of the app's own stands in the way, such as a foreign key on something of ours.
     *
     * @return array<int,string>
     */
    private static function wishes(): array
    {
        return [
            // Somebody whose company signs them in can have the address of another account. The index of step 5 holds for all others.
            5 => 'alter table auth.users drop constraint users_email_key',
        ];
    }

    public static function latest(): int
    {
        return max(array_keys(self::steps()));
    }

    /** Runs what this project does not have yet. Safe to call again at any time. */
    public static function bring(Project $project): int
    {
        $db = $project->db;
        $store = $project->store();
        if (! $db->lock($project->config['prefix'].'setup', 60)) {
            throw new SqlError('Another update of this project is still running', '55P03');
        }
        try {
            if (! $store->exists()) {
                $store->create();
            }
            if ($db->mysql) {
                Applier::prepare($db, $project->config['prefix']);
            } else {
                (new Postgres($db))->helpers(false);
            }
            $project->useCatalog(null);
            $at = $project->catalog()->step;
            foreach (self::steps() as $number => $sql) {
                if ($number <= $at) {
                    continue;
                }
                $run = fn (string $sql) => $db->mysql ? (new Applier($project))->sql($sql, false, true) : (new PostgresScript($project, $project->engine()))->run($sql, system: true);
                trim($sql) === '' || $run($sql);
                $project->useCatalog(null);
                if ($number === 8) {
                    (new \Socket\Core\Ai\Headers($project))->seal();
                }
                if ($number === 9) {
                    // What is left after some seconds, the scheduled jobs seal
                    (new \Socket\Core\Dashboard\Audit($project))->seal(20);
                    (new \Socket\Core\Dashboard\Content($project))->claim();
                }
                if ($number === 11) {
                    (new \Socket\Core\Ai\Sealed($project))->seal();
                }
                if (isset(self::wishes()[$number])) {
                    try {
                        $run(self::wishes()[$number]);
                    } catch (SqlError|\Socket\Core\Db\DbError) {
                        // Stays as it was
                    }
                    $project->useCatalog(null);
                }
                $catalog = $project->store()->load();
                $catalog->step = $number;
                $store->save($catalog);
                $project->useCatalog(null);
            }

            if (! $db->mysql) {
                (new Postgres($db))->helpers(true);
                $project->useCatalog(null);
            }

            return $project->catalog()->step;
        } finally {
            $db->unlock($project->config['prefix'].'setup');
        }
    }

    /** Removes a project's tables, and only those that this project made */
    public static function remove(Project $project): void
    {
        $db = $project->db;
        if (! $db->mysql) {
            (new Postgres($db))->remove($project);

            return;
        }
        $names = array_map(fn ($table) => $table['phys'], array_filter($project->catalog()->tables, fn ($table) => $table['kind'] === 'table'));
        $db->run('set foreign_key_checks = 0');
        try {
            foreach ([...$names, $project->config['prefix'].'socket__journal', $project->config['prefix'].'socket__catalog'] as $name) {
                $db->run('drop table if exists '.\Socket\Core\Db\Db::quote($name));
            }
        } finally {
            $db->run('set foreign_key_checks = 1');
        }
    }
}
