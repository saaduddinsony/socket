<?php

namespace App\Dashboard;

/** A merge that was not made, with what the page needs to help the person on */
final class MergeRefused extends \RuntimeException
{
    public function __construct(public readonly int $status, string $message, public readonly array $about)
    {
        parent::__construct($message);
    }
}
