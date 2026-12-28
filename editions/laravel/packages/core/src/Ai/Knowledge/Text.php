<?php

namespace Socket\Core\Ai\Knowledge;

/** A part of a PDF, as Pdf reads it */
final class Text
{
    public function __construct(public readonly string $bytes) {}
}
