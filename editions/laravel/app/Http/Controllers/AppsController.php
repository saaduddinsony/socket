<?php

namespace App\Http\Controllers;

use App\Dashboard\Connections;
use App\Socket\Address;
use App\Socket\Answer;
use App\Socket\Install;
use Socket\Core\Http\Reply;
use Symfony\Component\HttpFoundation\Response;

/** What an AI tool asks before anybody has signed in for it. It looks at no cookies. */
final class AppsController
{
    public function __invoke(Install $install, Connections $connections): Response
    {
        if (! $install->done()) {
            return Answer::of(Reply::json(['error' => 'not_found'], 404));
        }
        $request = Address::request();

        return Answer::of($connections->open($request->method, rtrim(Address::path(), '/'), $request));
    }
}
