<?php

namespace Socket\Core\Http;

use Socket\Core\Support\Json;

final class Reply
{
    /** @param array<string,string> $headers @param string|\Closure():void $body text, or a function that prints it */
    public function __construct(
        public int $status = 200,
        public string|\Closure $body = '',
        public array $headers = [],
    ) {}

    public static function json(mixed $value, int $status = 200, array $headers = []): self
    {
        return new self($status, Json::encode($value), $headers + ['content-type' => 'application/json; charset=utf-8']);
    }

    public static function none(int $status = 204, array $headers = []): self
    {
        return new self($status, '', $headers);
    }

    public static function redirect(string $url, int $status = 303): self
    {
        return new self($status, '', ['location' => $url, 'cache-control' => 'no-store']);
    }
}
