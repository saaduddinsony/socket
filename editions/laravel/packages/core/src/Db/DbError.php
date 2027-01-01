<?php

namespace Socket\Core\Db;

/** What a database refused, with the code Postgres would have given it. */
final class DbError extends \RuntimeException
{
    public function __construct(
        string $message,
        public readonly string $sqlstate,
        public readonly ?string $details = null,
        public readonly ?string $hint = null,
        /** The database's own number for the error */
        public readonly int|string $native = 0,
        ?\Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    /** The same error in other words */
    public function with(string $message, ?string $details): self
    {
        return new self($message, $this->sqlstate, $details, $this->hint, $this->native, $this);
    }
}
