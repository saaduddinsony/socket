<?php

namespace App\Socket;

use Illuminate\Filesystem\Filesystem;
use Illuminate\Foundation\Application as Laravel;
use Illuminate\Foundation\PackageManifest;
use Illuminate\Foundation\ProviderRepository;

/**
 * Laravel writes the lists of what it starts to disk, and trusts them for good. On a host whose disk
 * is full, half a list would then break every later request. Socket's list is short, so it is made
 * anew each time and no such file exists.
 */
final class Application extends Laravel
{
    protected function registerBaseBindings()
    {
        parent::registerBaseBindings();
        $this->singleton(PackageManifest::class, fn () => new class(new Filesystem, $this->basePath(), $this->getCachedPackagesPath()) extends PackageManifest
        {
            public function build() {}

            protected function getManifest()
            {
                return [];
            }
        });
    }

    public function registerConfiguredProviders()
    {
        $list = new class($this, new Filesystem, $this->getCachedServicesPath()) extends ProviderRepository
        {
            public function loadManifest()
            {
                return null;
            }

            public function writeManifest($manifest)
            {
                return ['when' => []] + $manifest;
            }
        };
        $list->load($this->make('config')->get('app.providers'));
        $this->fireAppCallbacks($this->registeredCallbacks);
    }
}
