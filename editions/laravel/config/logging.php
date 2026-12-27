<?php

return [
    'default' => 'socket',
    'channels' => [
        'socket' => ['driver' => 'daily', 'path' => storage_path('logs/socket.log'), 'level' => 'warning', 'days' => 14, 'permission' => 0600],
        'null' => ['driver' => 'monolog', 'handler' => Monolog\Handler\NullHandler::class],
    ],
];
