<?php

namespace Socket\Core\Ai\Knowledge;

/** Reads the files in a zip, which is what documents of Word, Excel and PowerPoint are. It needs no extension. */
final class Pack
{
    /** No part of a document is larger than this, and all that is read of one together neither */
    private const MOST = 48_000_000;

    private int $read = 0;

    /** @param array<string,array{0:int,1:int,2:int}> $files name => method, size packed, place */
    private function __construct(private string $data, private array $files) {}

    public static function open(string $data): self
    {
        $end = strrpos(substr($data, -66_000), "PK\x05\x06");
        if ($end === false) {
            throw new Unreadable('This file is damaged, or not what its name says');
        }
        $end += max(0, strlen($data) - 66_000);
        $about = @unpack('vcount/Vsize/Vat', substr($data, $end + 10, 10));
        $files = [];
        $at = $about['at'] ?? 0;
        for ($index = 0; $index < ($about['count'] ?? 0) && substr($data, $at, 4) === "PK\x01\x02"; $index++) {
            $one = @unpack('vflags/vmethod/x8/Vpacked/Vsize/vname/vextra/vcomment/x8/Vplace', substr($data, $at + 8, 38)) ?: throw new Unreadable('This file is damaged');
            if ($one['flags'] & 1) {
                throw new Unreadable('This file is locked with a password. Save it without one, and upload it again.');
            }
            $files[substr($data, $at + 46, $one['name'])] = [$one['method'], $one['packed'], $one['place']];
            $at += 46 + $one['name'] + $one['extra'] + $one['comment'];
        }

        return new self($data, $files);
    }

    public function has(string $name): bool
    {
        return isset($this->files[$name]);
    }

    /** @return list<string> */
    public function names(): array
    {
        return array_map(strval(...), array_keys($this->files));
    }

    public function file(string $name): string
    {
        [$method, $packed, $place] = $this->files[$name] ?? [0, 0, -1];
        $head = $place < 0 ? false : @unpack('vname/vextra', substr($this->data, $place + 26, 4));
        if ($head === false) {
            return '';
        }
        $part = substr($this->data, $place + 30 + $head['name'] + $head['extra'], $packed);
        $text = match ($method) {
            0 => $part,
            8 => $this->unpacked($part),
            default => throw new Unreadable('This file is packed in a way that Socket cannot read'),
        };
        $this->read += strlen($text);
        if ($this->read > self::MOST) {
            throw new Unreadable('This file unpacks to more than Socket reads');
        }

        return $text;
    }

    private function unpacked(string $part): string
    {
        $unpack = inflate_init(ZLIB_ENCODING_RAW);
        $text = '';
        foreach (str_split($part, 16_384) as $piece) {
            $more = @inflate_add($unpack, $piece);
            if ($more === false) {
                throw new Unreadable('This file is damaged');
            }
            $text .= $more;
            if ($this->read + strlen($text) > self::MOST) {
                throw new Unreadable('This file unpacks to more than Socket reads');
            }
        }

        return $text;
    }

    /** @return \XMLReader a part of the document, piece by piece */
    public function xml(string $name): \XMLReader
    {
        if (! class_exists(\XMLReader::class)) {
            throw new Unreadable('Reading this kind of file needs the xmlreader extension of PHP');
        }
        $text = $this->file($name);
        // Such documents have no use for one, and it is the way to make a small file grow without end.
        // Written in another alphabet, it would not show.
        $strange = preg_match('/^.{0,80}encoding\s*=\s*["\'](?!utf-?8|utf-?16|us-ascii)/is', $plain = str_replace("\0", '', $text));
        if ($strange || preg_match('/<!DOCTYPE|<!ENTITY/i', $plain) || str_starts_with($text, "\x4C\x6F\xA7\x94")) {
            throw new Unreadable('This file holds something that no document of this kind has');
        }
        $xml = new \XMLReader;
        if ($text === '' || ! @$xml->XML($text, null, LIBXML_NONET | LIBXML_NOWARNING | LIBXML_NOERROR | LIBXML_COMPACT)) {
            throw new Unreadable('This file is damaged: '.basename($name).' is missing in it');
        }

        return $xml;
    }

    /** @return array<string,string> what the relations of a part lead to, by their id */
    public function relations(string $name): array
    {
        $folder = dirname($name);
        $path = "{$folder}/_rels/".basename($name).'.rels';
        $found = [];
        if (! $this->has($path)) {
            return $found;
        }
        $xml = $this->xml($path);
        while (@$xml->read()) {
            if ($xml->nodeType === \XMLReader::ELEMENT && $xml->localName === 'Relationship' && $xml->getAttribute('TargetMode') !== 'External') {
                $to = (string) $xml->getAttribute('Target');
                $parts = [];
                foreach (explode('/', str_starts_with($to, '/') ? substr($to, 1) : "{$folder}/{$to}") as $part) {
                    $part === '..' ? array_pop($parts) : ($part !== '.' && $part !== '' && $parts[] = $part);
                }
                $found[(string) $xml->getAttribute('Id')] = implode('/', $parts);
            }
        }

        return $found;
    }
}
