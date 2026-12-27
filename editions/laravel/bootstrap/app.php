<?php

use App\Socket\Application;
use App\Socket\Install;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Foundation\Http\Middleware\InvokeDeferredCallbacks;
use Illuminate\Support\Facades\Route;

$app = Application::configure(basePath: dirname(__DIR__))
    ->withRouting(using: fn () => Route::group([], base_path('routes/web.php')), commands: __DIR__.'/../routes/console.php')
    ->withMiddleware(function (Middleware $middleware): void {
        // Socket reads requests itself: sizes, encodings and empty texts must arrive as they were sent.
        // An empty list here would mean Laravel's own, which refuses what is larger than post_max_size.
        $middleware->use([InvokeDeferredCallbacks::class]);
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(fn () => true);
    })
    ->create();

// Laravel sees every error and Socket's own log keeps it. PHP's copy would lie in the website on many hosts.
if (function_exists('ini_set')) {
    ini_set('log_errors', '0');
}

$app->useStoragePath(Install::here()->path('laravel'));
$app->usePublicPath(Install::here()->web);

return $app;
