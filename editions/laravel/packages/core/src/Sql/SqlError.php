<?php

namespace Socket\Core\Sql;

/** Something is wrong with, or not possible for, a piece of SQL. Carries a Postgres error code. */
class SqlError extends \RuntimeException
{
    public function __construct(
        string $message,
        public readonly string $sqlstate = '42601',
        public readonly ?string $details = null,
        public readonly ?string $hint = null,
        ?\Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    /** SQL that is valid Postgres and has no translation here */
    public static function unsupported(string $what): self
    {
        return new Unsupported("{$what} is not available on this database");
    }
}
