<?php

namespace Socket\Core;

/** A request that ends in an error answer. Every part of the API turns it into its own JSON shape. */
class Fail extends \RuntimeException
{
    public function __construct(
        public readonly int $status,
        public readonly string $errorCode,
        string $message,
        public readonly ?string $details = null,
        public readonly ?string $hint = null,
        public readonly array $headers = [],
        ?\Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
