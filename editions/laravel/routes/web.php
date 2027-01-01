<?php

use App\Http\Controllers\AppsController;
use App\Http\Controllers\CronController;
use App\Http\Controllers\DashboardController;
use App\Http\Controllers\InstallController;
use App\Http\Controllers\PagesController;
use App\Http\Controllers\ProjectController;
use Illuminate\Support\Facades\Route;

$all = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

Route::match(['GET', 'POST'], 'install/{step?}', InstallController::class);

// A project's own API. The first project has the short addresses.
$api = '(?:rest|auth|storage|realtime|functions|graphql|socket)/v1(?:/.*)?';
Route::match($all, 'projects/{ref}/{path}', ProjectController::class)->where('path', "api/.*|{$api}");
Route::match($all, '{path}', ProjectController::class)->where('path', $api);
Route::match($all, '.well-known/{path}', ProjectController::class)->where('path', '(?:oauth-authorization-server|openid-configuration)(?:/projects/[a-z0-9-]+)?/auth/v1');

Route::match(['GET', 'POST'], 'cron/{token}', CronController::class);

// AI tools
Route::match($all, 'api/mcp/oauth/{step}', AppsController::class)->whereIn('step', ['token', 'register', 'revoke']);
Route::match($all, '.well-known/{about}', AppsController::class)->where('about', 'oauth-authorization-server|openid-configuration|oauth-protected-resource(?:/(?:projects/[a-z0-9-]+/)?mcp)?');
Route::match($all, 'mcp', DashboardController::class);
Route::match($all, 'projects/{ref}/mcp', DashboardController::class);

Route::match($all, 'api/{path}', DashboardController::class)->where('path', '.*');
Route::match($all, 'v1/{path}', DashboardController::class)->where('path', '.*');

Route::match($all, '{path?}', PagesController::class)->where('path', '.*');
