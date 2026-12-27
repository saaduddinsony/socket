<?php

return [
    'default' => 'socket',
    'channels' => [
        'socket' => ['driver' => 'custom', 'via' => App\Socket\Log::class, 'level' => 'warning'],
        'null' => ['driver' => 'monolog', 'handler' => Monolog\Handler\NullHandler::class],
        // Where Laravel writes if the channel above cannot be made. Its own choice would be a readable file.
        'emergency' => ['path' => 'php://stderr'],
    ],
];
