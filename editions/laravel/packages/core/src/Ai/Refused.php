<?php

namespace Socket\Core\Ai;

/** An answer of the AI service that says no in more than one field */
final class Refused extends \RuntimeException
{
    /** @param array<string,mixed> $body */
    public function __construct(public readonly int $status, public readonly array $body)
    {
        parent::__construct((string) ($body['message'] ?? $body['error'] ?? ''));
    }
}
