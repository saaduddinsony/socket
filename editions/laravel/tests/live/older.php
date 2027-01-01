<?php

// Takes an installation back to step 8, puts lines into the activity log and saved queries as they were kept then, and brings it up to date

use App\Socket\Install;
use App\Socket\Projects;
use Illuminate\Contracts\Console\Kernel;
use Socket\Core\Schema\Setup;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

$root = dirname(__DIR__, 2);
require "{$root}/vendor/autoload.php";
Install::boot($root, "{$root}/public");
$app = require "{$root}/bootstrap/app.php";
$app->make(Kernel::class)->bootstrap();
$project = $app->make(Projects::class)->find('default');
$given = json_decode(stream_get_contents(STDIN), true);
$audit = $project->table('socket.audit');
foreach ($given['lines'] as $line) {
    $project->db->run("insert into {$audit} (occurred_at, actor_id, actor_email, actor_role, action, method, path, status, project_ref, ip, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [Time::in(-60), $line['actor'], "{$line['actor']}@example.com", 'Owner', $line['action'], 'POST', $line['path'] ?? '/api/x', $line['status'] ?? 200, 'default', '192.0.2.7', json_encode((object) ($line['detail'] ?? []))]);
}
foreach ($given['queries'] as $name => $owner) {
    $project->db->run("insert into {$project->table('socket.content')} (id, type, name, visibility, favorite, owner, content, inserted_at, updated_at) values (?, 'sql', ?, 'user', '0', ?, '{}', '2026-12-01 00:00:00', '2026-12-01 00:00:00')", [Uuid::v4(), $name, $owner]);
}
$catalog = $project->store()->load();
$catalog->step = 8;
$project->store()->save($catalog);
$project->useCatalog(null);
echo Setup::bring($project), ' ', $project->db->value("select count(*) from {$audit} where action <> 'sealed'");
