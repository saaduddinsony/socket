<?php

namespace App\Http\Controllers;

use App\Socket\Address;
use App\Socket\Answer;
use App\Socket\Install;
use App\Socket\Projects;
use Socket\Core\Http\Reply;
use Socket\Core\Jobs\Runner;
use Socket\Core\Server;
use Symfony\Component\HttpFoundation\Response;

/** The API of a project: /rest/v1, /auth/v1 and the others. */
final class ProjectController
{
    public function __invoke(Install $install, Projects $projects): Response
    {
        if (! $install->done()) {
            return Answer::of(Reply::json(['message' => 'Socket is not installed yet. Open '.Address::seen().'/install in a browser.'], 503));
        }
        $path = Address::path();
        $ref = 'default';
        if (preg_match('#^/projects/([a-z0-9-]+)(/.*)$#', $path, $m)) {
            [, $ref, $path] = $m;
        }
        $project = $projects->find($ref);
        if ($project === null) {
            return Answer::of(Reply::json(['message' => 'There is no project at this address'], 404));
        }
        app()->instance('socket.ref', $ref);
        $reply = (new Server($project))->handle(Address::request($path));
        app()->terminating(fn () => Runner::after($project));

        return Answer::of($reply);
    }
}
