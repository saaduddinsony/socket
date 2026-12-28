<?php

namespace Socket\Core\Ai;

/** A model did not answer, or not to the end */
final class LlmError extends \RuntimeException
{
    /** @param bool $again whether the same request may well work in a moment @param ?float $wait how many seconds the provider asked for */
    public function __construct(string $message, public readonly int $status = 0, public readonly bool $again = false, public readonly ?float $wait = null)
    {
        parent::__construct($message);
    }
}
