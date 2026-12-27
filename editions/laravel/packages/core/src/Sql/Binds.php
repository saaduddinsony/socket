<?php

namespace Socket\Core\Sql;

/**
 * Collects the values of a query. Pieces of SQL can be put together in any order: each value
 * leaves a mark, and finish() turns the marks into "?" in the order they ended up in.
 */
final class Binds
{
    private array $values = [];

    public function add(mixed $value): string
    {
        $this->values[] = $value;

        return "\x01".(count($this->values) - 1)."\x02";
    }

    /** @return array{0:string,1:list<mixed>} */
    public function finish(string $sql): array
    {
        $params = [];
        $sql = preg_replace_callback("/\x01(\d+)\x02/", function ($m) use (&$params) {
            $params[] = $this->values[(int) $m[1]];

            return '?';
        }, $sql);

        return [$sql, $params];
    }
}
