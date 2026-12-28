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

    /** How many answers are being read inside Socket right now */
    private static int $inside = 0;

    /**
     * Whether nobody waits for what is printed any more. Socket itself always does, also after the visitor was sent
     * away: without this, a document read in the background would end where the visitor left.
     */
    public static function isInVain(): bool
    {
        return self::$inside === 0 && (bool) connection_aborted();
    }

    /** All of the content, for use inside Socket. $whole: a file, which has the size that its headers say. */
    public function text(bool $whole = false): string
    {
        if (is_string($this->body)) {
            return $this->body;
        }
        self::$inside++;
        ob_start();
        try {
            ($this->body)();
        } finally {
            $text = (string) ob_get_clean();
            self::$inside--;
        }
        if ($whole && isset($this->headers['content-length']) && strlen($text) !== (int) $this->headers['content-length']) {
            throw new \RuntimeException('A file could not be read to its end');
        }

        return $text;
    }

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
