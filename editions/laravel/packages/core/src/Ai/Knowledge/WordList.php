<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Project;

/** The database's own list of the words in all pieces. A copy of a project or a restored one has none at first. */
final class WordList
{
    /** @return bool whether it had to be made */
    public static function make(Project $project): bool
    {
        $db = $project->db;
        $table = $project->table('ai.chunks');
        if ($db->mysql) {
            $name = trim($table, '`');
            if ($db->value("select 1 from information_schema.statistics where table_schema = database() and table_name = ? and index_type = 'FULLTEXT' limit 1", [$name]) !== null) {
                return false;
            }
            $db->raw("alter table {$table} add fulltext index socket_words (`text`)");

            return true;
        }
        $db->raw("create index if not exists socket_words on {$table} using gin (to_tsvector('simple', \"text\"))");

        return true;
    }
}
