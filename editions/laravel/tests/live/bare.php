<?php

// Reads a list of [SQL, whether it went wrong] and answers with what the activity log keeps of each. With "columns": what Socket's own
// tables have that read-only access can read.

require __DIR__.'/../../vendor/autoload.php';

if (($argv[1] ?? '') === 'columns') {
    $open = [];
    $at = null;
    foreach (explode("\n", Socket\Core\Support\Resource::text('system.sql')) as $line) {
        if (preg_match('/^create table (\w+)\.(\w+)/', $line, $m)) {
            $at = ['schema' => $m[1], 'name' => $m[2]];
        } elseif (preg_match('/^alter table (\w+)\.(\w+) add column (\w+)/', $line, $m)) {
            $open["{$m[1]}.{$m[2]}"][] = $m[3];
        } elseif (str_starts_with($line, ')')) {
            $at = null;
        } elseif ($at !== null && preg_match('/^  (\w+) /', $line, $m) && ! in_array($m[1], ['primary', 'unique', 'constraint', 'foreign', 'check'], true)) {
            $open["{$at['schema']}.{$at['name']}"][] = $m[1];
        }
    }
    foreach ($open as $name => $columns) {
        [$schema, $table] = explode('.', $name);
        $open[$name] = array_values(array_diff($columns, Socket\Core\Engine\Veil::of(['schema' => $schema, 'name' => $table])));
    }
    ksort($open);
    echo json_encode($open);
    exit;
}
echo json_encode(array_map(function ($one) {
    $bare = Socket\Core\Dashboard\Copilot\Definition::bare($one[0], 500, $one[1]);

    return [$bare, Socket\Core\Dashboard\Copilot\Definition::bare($bare, 500, $one[1])];
}, json_decode(stream_get_contents(STDIN), true)), JSON_UNESCAPED_UNICODE);
