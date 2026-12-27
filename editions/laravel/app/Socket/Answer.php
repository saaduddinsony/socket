<?php

namespace App\Socket;

use Socket\Core\Http\Reply;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpFoundation\StreamedResponse;

/** Turns an answer of the core into one of Laravel's */
final class Answer
{
    public static function of(Reply $reply): Response
    {
        if ($reply->body instanceof \Closure) {
            $response = new StreamedResponse($reply->body, $reply->status);
        } else {
            $response = new Response($_SERVER['REQUEST_METHOD'] === 'HEAD' ? '' : $reply->body, $reply->status);
            if ($reply->status !== 204 && $reply->status !== 304 && ! isset($reply->headers['content-length'])) {
                $response->headers->set('Content-Length', (string) strlen($reply->body));
            }
        }
        $response->headers->remove('cache-control');
        foreach ($reply->headers as $name => $value) {
            $response->headers->set($name, $value);
        }
        if (! isset($reply->headers['cache-control'])) {
            $response->headers->set('Cache-Control', 'no-cache, private');
        }

        return $response;
    }
}
