<?php

// walls.php <folder> <range|plain> <addresses of this machine> [allowed place]: what a Deno that takes ranges of IPv6,
// or one that does not, is kept from. Neither the Deno nor the addresses are real.

namespace Socket\Core\Functions {
    function net_get_interfaces(): array
    {
        return ['eth0' => ['unicast' => array_map(fn ($one) => ['address' => $one], explode(',', $GLOBALS['argv'][3]))]];
    }
}

namespace {
    use Socket\Core\Db\Db;
    use Socket\Core\Fail;
    use Socket\Core\Functions\Walls;
    use Socket\Core\Project;

    require __DIR__.'/../../vendor/autoload.php';

    [, $folder, $kind] = $argv;
    putenv('SOCKET_ALLOW_LOCAL_REQUESTS='.($argv[4] ?? ''));
    $deno = "{$folder}/deno";
    file_put_contents($deno, "#!/bin/sh\ncase \"\$*\" in *range*) ".($kind === 'range' ? 'case "$*" in *"[fc00::]/7"*) echo held;; *) exit 1;; esac' : 'exit 1').";; *) echo held;; esac\n");
    chmod($deno, 0700);
    $project = new Project((new ReflectionClass(Db::class))->newInstanceWithoutConstructor(), ['ref' => 'default', 'data_dir' => $folder, 'url' => 'https://example.com']);
    try {
        echo implode("\n", explode(',', Walls::around($project, $deno)[0]));
    } catch (Fail $fail) {
        echo $fail->status, ' ', $fail->getMessage();
    }
}
