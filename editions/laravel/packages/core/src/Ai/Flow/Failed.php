<?php

namespace Socket\Core\Ai\Flow;

/** A block could not do what it is for. What it has to say all the same goes along. */
final class Failed extends \RuntimeException
{
    /** @param array<string,mixed> $said */
    public function __construct(string $message, public readonly array $said = [])
    {
        parent::__construct($message);
    }
}
