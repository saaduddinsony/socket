<?php

use App\Http\Controllers\CronController;
use App\Socket\Gate;
use App\Socket\Install;
use App\Socket\Projects;
use Illuminate\Support\Facades\Artisan;
use Socket\Core\Realtime\Sockets;

// A program that keeps running ends when another package is put in its place. What started it starts the new one.
$packages = function (): Closure {
    $mark = fn () => is_file(Gate::note()) ? 'changing' : (is_file(base_path('package.php')) ? (string) @file_get_contents(base_path('package.php')) : '');
    $first = $mark();

    return fn () => $mark() !== $first;
};

Artisan::command('socket:cron', function (Projects $projects) {
    $this->line(CronController::run($projects));
})->purpose('Runs what is due. Call it once a minute.');

Artisan::command('socket:work {--sockets=127.0.0.1:6001 : where the websocket server listens, or "off"}', function (Install $install, Projects $projects) use ($packages) {
    $changed = $packages();
    $child = null;
    if ($this->option('sockets') !== 'off') {
        // The websocket server is a program of its own, so that a slow job never holds it up
        if (! function_exists('proc_open')) {
            $this->warn('This server does not let PHP start programs, so there is no websocket server.');
        }
    }
    $start = fn () => $this->option('sockets') === 'off' || ! function_exists('proc_open') ? null : proc_open([PHP_BINARY, base_path('artisan'), 'socket:sockets', $this->option('sockets')], [STDIN, STDOUT, STDERR], $pipes);
    $child = $start();
    $this->info('Working. Stop with Ctrl+C.');
    $known = json_encode($install->get('projects', []));
    while (true) {
        if (! Gate::enter()) {
            // A new version comes. What keeps this program running starts that one.
            break;
        }
        $install->reread();
        $projects->forgetAll();
        $now = json_encode($install->get('projects', []));
        if ($now !== $known && $child !== null) {
            // A project was added, or a restore gave one other tables: the websocket server starts again
            $known = $now;
            proc_terminate($child);
        }
        CronController::run($projects);
        Gate::leave();
        for ($second = 0; $second < 15; $second++) {
            sleep(1);
            if ($changed()) {
                break 2;
            }
            if ($child !== null && ! proc_get_status($child)['running']) {
                $child = $start();
            }
        }
        if (memory_get_usage() > 200_000_000) {
            break;
        }
    }
    $child !== null && proc_terminate($child);
})->purpose('Keeps running on a server that allows it: jobs, webhooks and websockets without a wait.');

Artisan::command('socket:sockets {address=127.0.0.1:6001}', function (Install $install, Projects $projects) use ($packages) {
    Gate::leave();
    $all = array_map(fn ($entry) => $projects->find($entry['ref']), $projects->all());
    $base = (string) parse_url($install->get('url'), PHP_URL_PATH);
    (new Sockets(function (string $path) use ($projects, $base) {
        $path = $base !== '' && str_starts_with($path, $base) ? substr($path, strlen($base)) : $path;

        return $path === '' ? $projects->find('default') : (preg_match('#^/projects/([a-z0-9-]+)$#', $path, $m) ? $projects->find($m[1]) : null);
    }))->run($this->argument('address'), $all, fn ($message) => $this->error($message), $packages());
})->purpose('The websocket server alone.');

Artisan::command('socket:allow {place? : a host of the inner network, host:port, or http for alerts to addresses without https} {--remove}', function (Install $install) {
    $place = strtolower((string) $this->argument('place'));
    if ($place !== '' && ! preg_match('/^([a-z0-9._-]+|\[[0-9a-f:.]+\]|[0-9a-f:.]+)(:\d{1,5})?$/D', $place)) {
        $this->error('Give a host, such as keycloak or 10.0.0.5, with a port if only that one is meant: keycloak:8080. Or http, for alerts to addresses without https.');

        return 1;
    }
    if ($place !== '') {
        $install->change(function (array $config) use ($place) {
            $others = array_values(array_diff($config['allowed_inside'] ?? [], [$place]));
            $config['allowed_inside'] = $this->option('remove') ? $others : [...$others, $place];

            return $config;
        });
    }
    $this->line(implode("\n", $install->get('allowed_inside', [])) ?: 'Webhooks, hooks, sign-in providers and agents reach the internet only.');
})->purpose('Lets webhooks, hooks, sign-in providers and agents reach a place in the inner network of this server.');

Artisan::command('socket:reset-login', function (Install $install) {
    $password = rtrim(strtr(base64_encode(random_bytes(12)), '+/', '-_'), '=');
    $install->change(function (array $config) use ($password) {
        $config['login'] = ['password' => password_hash($password, PASSWORD_BCRYPT, ['cost' => 12]), 'totp' => null, 'codes' => []] + $config['login'];

        return $config;
    });
    foreach (glob($install->path('sessions/*')) ?: [] as $session) {
        @unlink($session);
    }
    $this->info("User name: {$install->get('login')['username']}");
    $this->info("New password: {$password}");
})->purpose('Sets a new password for the dashboard, and turns its second step off.');
