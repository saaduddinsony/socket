<?php

namespace Socket\Core\Sql;

/** Valid Postgres SQL that this install cannot run. It may be kept, but never run as a guess. */
final class Unsupported extends SqlError
{
    public function __construct(string $message)
    {
        parent::__construct($message, '0A000');
    }
}
