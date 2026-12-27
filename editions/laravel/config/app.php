<?php

// What an owner sets is not here but in the data folder, see App\Socket\Install.
return [
    'name' => 'Socket',
    'env' => env('APP_ENV', 'production'),
    'debug' => (bool) env('APP_DEBUG', false),
    'url' => 'http://localhost',
    'timezone' => 'UTC',
    'locale' => 'en',
    'fallback_locale' => 'en',
    'cipher' => 'AES-256-CBC',
    'key' => null,
    'maintenance' => ['driver' => 'file'],
];
