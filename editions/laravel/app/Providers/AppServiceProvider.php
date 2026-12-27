<?php

namespace App\Providers;

use App\Socket\Install;
use App\Socket\Projects;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $install = Install::here();
        $this->app->instance(Install::class, $install);
        $this->app->singleton(Projects::class);
        $this->app->instance('socket.ref', 'default');
        if ($install->done()) {
            config(['app.key' => 'base64:'.$install->get('app_key'), 'app.url' => $install->get('url')]);
        }
    }
}
