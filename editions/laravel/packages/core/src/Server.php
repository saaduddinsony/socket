<?php

namespace Socket\Core;

use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;

/** Sends a request to the part of Socket it is for. Paths are below the project's address. */
final class Server
{
    public function __construct(private Project $project) {}

    private const CORS = [
        'access-control-allow-origin' => '*',
        'access-control-expose-headers' => 'Content-Range, Content-Location, Location, Content-Encoding, X-Total-Count, X-Relay-Error, Link, Upload-Offset, Upload-Length, Tus-Resumable, Tus-Version, Tus-Extension, X-Supabase-Api-Version',
    ];

    public function handle(Request $request): Reply
    {
        // A function answers a browser's questions about other addresses itself
        $function = str_starts_with($request->path, '/functions/v1/');
        // The AI service takes the service key, which has no place in a browser
        $closed = str_starts_with($request->path, '/api/');
        if (! $function && ! $closed && $request->method === 'OPTIONS' && $request->header('origin') !== '' && $request->header('access-control-request-method') !== '') {
            return new Reply(204, '', self::CORS + [
                'access-control-allow-methods' => 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS,TRACE,CONNECT',
                'access-control-allow-headers' => $request->header('access-control-request-headers') ?: '*',
                'access-control-max-age' => '3600',
            ]);
        }
        try {
            $reply = $this->route($request);
        } catch (Fail $fail) {
            $reply = self::failed($request, $fail);
        } catch (Sql\SqlError|Db\DbError $error) {
            $reply = Reply::json(['code' => $error->sqlstate, 'message' => $error->getMessage(), 'error' => ['message' => $error->getMessage(), 'code' => $error->sqlstate]], 500);
            $this->project->host?->log('api', 'error', $error->getMessage(), ['code' => $error->sqlstate, 'path' => $request->path]);
        } catch (\Throwable $error) {
            // What went wrong inside is for the log, not for a visitor
            $this->project->host?->log('api', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'path' => $request->path]);
            $reply = Reply::json(['code' => 'unexpected_failure', 'message' => 'Something went wrong in Socket. The project\'s logs say what.', 'error' => 'Internal Server Error', 'statusCode' => '500'], 500);
        }
        $reply->headers += ($function || $closed ? [] : self::CORS) + ['x-content-type-options' => 'nosniff'];

        return $reply;
    }

    private static function failed(Request $request, Fail $fail): Reply
    {
        return Reply::json([
            'code' => $fail->errorCode, 'message' => $fail->getMessage(), 'hint' => $fail->hint, 'details' => $fail->details,
            'error' => ['message' => $fail->getMessage(), 'code' => $fail->errorCode],
        ], $fail->status, $fail->headers);
    }

    private function route(Request $request): Reply
    {
        foreach ([
            '/rest/v1' => Rest\Api::class,
            '/auth/v1' => Auth\Api::class,
            '/storage/v1' => Storage\Api::class,
            '/realtime/v1' => Realtime\Api::class,
            '/functions/v1' => Functions\Api::class,
            '/graphql/v1' => Rest\GraphQl::class,
            '/socket/v1' => Contract\Api::class,
            '/api' => Ai\Api::class,
        ] as $prefix => $class) {
            if ($request->path === $prefix || str_starts_with($request->path, $prefix.'/')) {
                return (new $class($this->project))->handle($request->below(strlen($prefix)));
            }
        }
        throw new Fail(404, 'not_found', 'There is nothing at this address');
    }
}
