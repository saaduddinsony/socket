<?php

namespace App\Http\Controllers;

use App\Socket\Address;
use App\Socket\Answer;
use App\Socket\Install;
use App\Socket\Projects;
use Socket\Core\Http\Reply;
use Socket\Core\Dashboard\Traffic;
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
        } elseif (preg_match('#^/\.well-known/([a-z-]+)(?:/projects/([a-z0-9-]+))?/auth/v1$#D', $path, $m)) {
            // Where RFC 8414 looks for what a provider with a path in its address can do
            [$ref, $path] = [($m[2] ?? '') ?: 'default', "/auth/v1/.well-known/{$m[1]}"];
        }
        $project = $projects->find($ref);
        if ($project === null) {
            return Answer::of(Reply::json(['message' => 'There is no project at this address'], 404));
        }
        app()->instance('socket.ref', $ref);
        $began = hrtime(true);
        $reply = (new Server($project))->handle(Address::request($path));
        $ms = (int) ((hrtime(true) - $began) / 1e6);
        app()->terminating(function () use ($project, $path, $reply, $ms) {
            Traffic::count($project, $path, $reply->status, $ms, (int) ($_SERVER['CONTENT_LENGTH'] ?? 0), is_string($reply->body) ? strlen($reply->body) : (int) ($reply->headers['content-length'] ?? 0));
            Runner::after($project);
            \App\Socket\Health::after();
        });

        return Answer::of($reply);
    }
}
