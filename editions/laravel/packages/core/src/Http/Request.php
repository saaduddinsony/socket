<?php

namespace Socket\Core\Http;

/** A request, as the host around the core received it. */
final class Request
{
    private mixed $json = null;

    private bool $read = false;

    /**
     * @param  string  $path  below the project's address, from the first "/"
     * @param  string  $query  as sent, because PHP changes dots in names
     * @param  array<string,string>  $headers  names in small letters
     * @param  resource|string|null  $input
     * @param  ?array{fields:array<string,string>,files:list<array{path:string,type:string,name:string,size:int,error:int}>}  $form  a form that PHP has read already
     */
    public function __construct(
        public readonly string $method,
        public readonly string $path,
        public readonly string $query = '',
        public readonly array $headers = [],
        private mixed $input = null,
        public readonly string $ip = '',
        public readonly ?array $form = null,
    ) {}

    /** The same request, seen from below a part of its path */
    public function below(int $length): self
    {
        return new self($this->method, substr($this->path, $length) ?: '/', $this->query, $this->headers, $this->input, $this->ip, $this->form);
    }

    public function header(string $name, string $default = ''): string
    {
        return $this->headers[strtolower($name)] ?? $default;
    }

    /** @return list<array{0:string,1:string}> every name and value, in order */
    public function pairs(): array
    {
        $pairs = [];
        foreach (explode('&', $this->query) as $part) {
            if ($part !== '') {
                $sides = explode('=', $part, 2);
                $pairs[] = [urldecode($sides[0]), urldecode($sides[1] ?? '')];
            }
        }

        return $pairs;
    }

    public function param(string $name, ?string $default = null): ?string
    {
        foreach ($this->pairs() as [$key, $value]) {
            if ($key === $name) {
                return $value;
            }
        }

        return $default;
    }

    public function body(): string
    {
        if (is_resource($this->input)) {
            $this->input = (string) stream_get_contents($this->input);
        }

        return $this->input ?? '';
    }

    /** @return resource the body, for files too large to hold in memory */
    public function stream()
    {
        if (is_resource($this->input)) {
            return $this->input;
        }
        $stream = fopen('php://temp', 'r+b');
        fwrite($stream, $this->input ?? '');
        rewind($stream);

        return $stream;
    }

    /** The JSON body, or null when there is none */
    public function json(): mixed
    {
        if (! $this->read) {
            $this->read = true;
            $text = $this->body();
            if (trim($text) !== '') {
                $value = json_decode($text, false, 512, JSON_BIGINT_AS_STRING);
                if (json_last_error() !== JSON_ERROR_NONE) {
                    throw new \Socket\Core\Fail(400, 'bad_json', 'Could not parse request body as JSON: '.json_last_error_msg());
                }
                $this->json = $value;
            }
        }

        return $this->json;
    }

    /** @return array<string,mixed> the JSON body when it is an object; what is inside stays as it came */
    public function fields(): array
    {
        $value = $this->json();

        return $value instanceof \stdClass ? get_object_vars($value) : [];
    }

    /** @return array{0:string,1:array<string,string>} the kind of body, and its parameters */
    public function contentType(): array
    {
        $parts = explode(';', $this->header('content-type'));
        $options = [];
        foreach (array_slice($parts, 1) as $part) {
            $sides = explode('=', trim($part), 2);
            $options[strtolower($sides[0])] = trim($sides[1] ?? '', '"');
        }

        return [strtolower(trim($parts[0])), $options];
    }
}
