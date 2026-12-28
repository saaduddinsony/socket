<?php

// gone.php: reads documents as Socket does after the visitor was sent away, when PHP says that the connection is gone.
// Prints how many bytes there are of the file named, read by Socket and sent to the visitor.

namespace Socket\Core\Http {
    function connection_aborted(): int
    {
        return 1;
    }
}

namespace {
    use App\Socket\Install;
    use App\Socket\Projects;
    use Illuminate\Contracts\Console\Kernel;
    use Socket\Core\Http\Request;
    use Socket\Core\Storage\Api;

    $root = dirname(__DIR__, 2);
    require "{$root}/vendor/autoload.php";
    Install::boot($root, "{$root}/public");
    $app = require "{$root}/bootstrap/app.php";
    $app->make(Kernel::class)->bootstrap();
    $project = $app->make(Projects::class)->find('default');
    $key = $project->config['service_key'];
    $ask = fn () => (new Api($project))->handle(new Request('GET', "/object/authenticated/{$argv[1]}", '', ['authorization' => "Bearer {$key}", 'apikey' => $key], ''));
    $first = $ask();
    $first->status === 200 || exit("{$first->status} {$first->text()}");
    $read = strlen($ask()->text(true));
    ob_start();
    ($ask()->body)();
    $sent = strlen((string) ob_get_clean());
    echo $read, ' ', $sent;
}
