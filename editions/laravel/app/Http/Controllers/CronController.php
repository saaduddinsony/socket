<?php

namespace App\Http\Controllers;

use App\Socket\Install;
use App\Socket\Projects;
use Illuminate\Http\Response;
use Socket\Core\Jobs\Runner;

/** For hosts whose cron can only call an address. */
final class CronController
{
    public function __invoke(string $token, Install $install, Projects $projects): Response
    {
        if (! $install->done() || ! hash_equals((string) $install->get('cron_token'), $token)) {
            return new Response("Not found\n", 404, ['Content-Type' => 'text/plain']);
        }
        ignore_user_abort(true);
        @set_time_limit(300);

        return new Response(self::run($projects)."\n", 200, ['Content-Type' => 'text/plain', 'Cache-Control' => 'no-store']);
    }

    /** What the host's panel runs every minute. Its output would reach the owner as a mail each time. */
    public static function command(Install $install): string
    {
        return PHP_BINDIR.'/php '.$install->root.(is_file($install->root.'/artisan.php') ? '/artisan.php' : '/artisan').' socket:cron >/dev/null 2>&1';
    }

    /** For a service that calls an address instead */
    public static function address(Install $install): string
    {
        return $install->get('url').'/cron/'.$install->get('cron_token');
    }

    public static function run(Projects $projects): string
    {
        $ran = 0;
        foreach ($projects->all() as $entry) {
            app()->instance('socket.ref', $entry['ref']);
            $project = $projects->find($entry['ref']);
            $ran += (new Runner($project, true))->run() ? 1 : 0;
            @touch($project->path('jobs.cron'));
        }

        try {
            app(\App\Dashboard\PullRequests::class)->tick();
        } catch (\Throwable $error) {
            app(\App\Socket\Host::class)->log('branches', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'ref' => 'default']);
        }
        app()->instance('socket.ref', 'default');
        try {
            app(\App\Dashboard\Webhooks::class)->tick();
        } catch (\Throwable $error) {
            app(\App\Socket\Host::class)->log('webhooks', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'ref' => 'default']);
        }
        app(\App\Socket\Health::class)->run();
        try {
            app(\App\Socket\Releases::class)->due() && app(\App\Socket\Releases::class)->look();
            // Last, because it may end this program
            app(\App\Socket\Updater::class)->tick(40);
        } catch (\Throwable $error) {
            app(\App\Socket\Host::class)->log('updates', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'ref' => 'default']);
        }

        return "ok {$ran}";
    }
}
