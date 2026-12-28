<?php

namespace Socket\Core\Ai;

/** Nobody waits for this run any more, or its time is over */
final class Stopped extends \RuntimeException
{
    public function __construct(string $message = 'The run was stopped')
    {
        parent::__construct($message);
    }
}
