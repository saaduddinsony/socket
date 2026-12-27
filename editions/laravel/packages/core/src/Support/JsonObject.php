<?php

namespace Socket\Core\Support;

/** A JSON object that arrived in a request. It keeps the difference between {"0": 1} and [1]. */
final class JsonObject implements \JsonSerializable
{
    public function __construct(public array $fields) {}

    public function jsonSerialize(): mixed
    {
        return (object) $this->fields;
    }
}
