<?php

namespace Socket\Core\Contract;

use Socket\Core\Project;

/**
 * Rows that move in from another install, without waking the triggers that people wrote: what a
 * trigger does when a row is made, it did on the other install already.
 *
 * A row with a link to a row that is neither here nor on the same page is not written. The answer
 * names it, and the caller sends it again later. So a link that leads nowhere is never in the
 * database, not even between two pages. Rows that point at each other go in together when they are
 * on one page, also when they are in different tables.
 */
final class Quiet
{
    public function __construct(private Project $project) {}

    /**
     * @param  list<array{table:array,rows:list<array<string,mixed>>}>  $parts  rows as the engine takes them, see Engine::load()
     */
    public function write(array $parts, bool $skip): array
    {
        $catalog = $this->project->catalog();
        $done = $this->project->engine()->loadQuietly($parts, $skip);
        $answer = ['quiet' => true, 'inserted' => 0, 'skipped' => 0, 'parts' => [], 'waiting' => $done['waiting']];
        foreach ($parts as $index => ['table' => $table, 'rows' => $rows]) {
            $inserted = $done['inserted'][$index];
            $skipped = count($rows) - $inserted - count(array_filter($done['waiting'], fn ($one) => $one['part'] === $index));
            $answer['parts'][] = ['table' => "{$table['schema']}.{$table['name']}", 'inserted' => $inserted, 'skipped' => $skipped,
                // An owner may count on one of these, such as a list of who changed what
                'silenced' => $catalog->onInsert("{$table['schema']}.{$table['name']}")];
            $answer['inserted'] += $inserted;
            $answer['skipped'] += $skipped;
        }

        return $answer;
    }
}
