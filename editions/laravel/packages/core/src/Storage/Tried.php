<?php

namespace Socket\Core\Storage;

/** Ends a transaction that was only there to ask the policies */
final class Tried extends \RuntimeException
{
    public function __construct(public readonly int $count)
    {
        parent::__construct();
    }
}
