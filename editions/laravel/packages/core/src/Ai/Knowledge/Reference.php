<?php

namespace Socket\Core\Ai\Knowledge;

/** A part of a PDF, as Pdf reads it */
final class Reference
{
    public function __construct(public readonly int $number) {}
}
