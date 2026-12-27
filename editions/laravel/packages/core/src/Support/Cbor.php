<?php

namespace Socket\Core\Support;

/** Reads the small part of CBOR that WebAuthn uses: numbers, bytes, text, lists and maps of a known length. */
final class Cbor
{
    private int $at = 0;

    private function __construct(private string $bytes) {}

    /** @return array{0:mixed,1:int} the value, and where the next one begins */
    public static function read(string $bytes): array
    {
        $self = new self($bytes);

        return [$self->value(0), $self->at];
    }

    private function take(int $count): string
    {
        if ($count < 0 || $count > strlen($this->bytes) - $this->at) {
            throw new \UnexpectedValueException('The data ends too early');
        }
        $part = substr($this->bytes, $this->at, $count);
        $this->at += $count;

        return $part;
    }

    private function number(int $small): int
    {
        return match (true) {
            $small < 24 => $small,
            $small === 24 => ord($this->take(1)),
            $small === 25 => unpack('n', $this->take(2))[1],
            $small === 26 => unpack('N', $this->take(4))[1],
            $small === 27 => unpack('J', $this->take(8))[1],
            default => throw new \UnexpectedValueException('A length is missing'),
        };
    }

    private function value(int $depth): mixed
    {
        if ($depth > 8) {
            throw new \UnexpectedValueException('Too many levels');
        }
        $first = ord($this->take(1));
        $small = $first & 31;
        switch ($first >> 5) {
            case 0:
                return $this->number($small);
            case 1:
                return -1 - $this->number($small);
            case 2:
            case 3:
                return $this->take($this->number($small));
            case 4:
                $list = [];
                for ($count = $this->number($small); $count > 0; $count--) {
                    $list[] = $this->value($depth + 1);
                }

                return $list;
            case 5:
                $map = [];
                for ($count = $this->number($small); $count > 0; $count--) {
                    $key = $this->value($depth + 1);
                    if ((! is_int($key) && ! is_string($key)) || array_key_exists($key, $map)) {
                        throw new \UnexpectedValueException('A map has a key that cannot be');
                    }
                    $map[$key] = $this->value($depth + 1);
                }

                return $map;
            case 7:
                return match ($small) {
                    20 => false,
                    21 => true,
                    22, 23 => null,
                    default => throw new \UnexpectedValueException('A kind of value that is not used here'),
                };
        }
        throw new \UnexpectedValueException('A kind of value that is not used here');
    }
}
