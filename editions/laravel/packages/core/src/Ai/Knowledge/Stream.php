<?php

namespace Socket\Core\Ai\Knowledge;

/** A part of a PDF, as Pdf reads it */
final class Stream
{
    /** The object that it is, which a lock needs to know. Zero for one that lies in no lock of its own. */
    public int $number = 0;

    public int $generation = 0;

    public function __construct(public readonly array $about, public readonly string $raw) {}
}
