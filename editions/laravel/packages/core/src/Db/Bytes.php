<?php

namespace Socket\Core\Db;

/** Raw bytes for a bytea or BLOB column */
final class Bytes
{
    public function __construct(public readonly string $value) {}

    public function __toString(): string
    {
        return $this->value;
    }
}
