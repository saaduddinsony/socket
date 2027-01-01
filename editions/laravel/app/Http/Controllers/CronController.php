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

        return "ok {$ran}";
    }
}
