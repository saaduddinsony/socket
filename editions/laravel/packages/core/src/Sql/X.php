<?php

namespace Socket\Core\Sql;

/** A piece of compiled SQL and what kind of value it gives. */
final class X
{
    /**
     * @param  string  $type  a Postgres type, or 'unknown', 'null'
     * @param  bool  $constant  it reads no column, so it is the same for every row
     * @param  ?array  $interval  [months, days, microseconds, ?factor] of an interval
     * @param  ?array  $parts  ['e' => sql, 'sep' => text, 'drop' => int] for text cut into a list
     * @param  ?string  $literal  the text of a literal whose type is not settled yet
     */
    public function __construct(
        public string $sql,
        public string $type,
        public bool $constant = false,
        public ?array $interval = null,
        public ?array $parts = null,
        public ?string $literal = null,
        /** @var ?list<X> the items of a list written out */
        public ?array $items = null,
        public bool $aggregate = false,
        /** never null, so an index can sort it */
        public bool $solid = false,
        /** text that is put in order by its letters alone (collate "C") */
        public bool $plain = false,
        /** the hidden column with the number of a vector, see Near */
        public ?string $key = null,
    ) {}

    public function kind(): string
    {
        return $this->type === 'unknown' || $this->type === 'null' ? $this->type : Types::kind($this->type);
    }
}
