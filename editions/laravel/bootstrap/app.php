<?php

use App\Socket\Install;
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Support\Facades\Route;

$app = Application::configure(basePath: dirname(__DIR__))
    ->withRouting(using: fn () => Route::group([], base_path('routes/web.php')), commands: __DIR__.'/../routes/console.php')
    ->withMiddleware(function (Middleware $middleware): void {
        // Socket reads requests itself: sizes, encodings and empty texts must arrive as they were sent
        $middleware->use([]);
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(fn () => true);
    })
    ->create();

$app->useStoragePath(Install::here()->path('laravel'));
$app->usePublicPath(Install::here()->web);

return $app;
