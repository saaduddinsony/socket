<?php

// Calls what no address leads to yet. "read" <role> <SQL>: a notebook's query as somebody of that role. "who" <provider> <rules> <claims>:
// whom company sign-in takes somebody for.

use App\Dashboard\Company;
use App\Socket\Install;
use App\Socket\Projects;
use Illuminate\Contracts\Console\Kernel;
use Socket\Core\Dashboard\Query;
use Socket\Core\Dashboard\Who;

$root = dirname(__DIR__, 2);
require "{$root}/vendor/autoload.php";
Install::boot($root, "{$root}/public");
$app = require "{$root}/bootstrap/app.php";
$app->make(Kernel::class)->bootstrap();
try {
    if ($argv[1] === 'read') {
        $said = (new Query($app->make(Projects::class)->find('default'), new Who('x', '', '', (int) $argv[2])))->read($argv[3], true, 10, 5);
    } else {
        $install = $app->make(Install::class);
        $install->change(fn (array $config) => ['company' => ['rules' => json_decode($argv[3], true)]] + $config);
        $said = (new ReflectionMethod(Company::class, 'whoIs'))->invoke($app->make(Company::class), json_decode($argv[4], true), json_decode($argv[2], true));
        $install->change(fn (array $config) => array_diff_key($config, ['company' => 1]));
    }
} catch (Throwable $error) {
    $said = ['error' => $error->getMessage()];
}
echo json_encode($said);
