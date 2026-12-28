<?php

namespace Socket\Core\Ai\Knowledge;

/**
 * Reads the text of a PDF, page by page. It needs no program on the host.
 *
 * What is written as text comes out in the order it was drawn, with lines, paragraphs and headings. What was scanned has
 * no text, and a page of it comes out empty.
 */
final class Pdf
{
    private const DEEPEST = 60;

    /** How much of what draws one page is read */
    private const PAGE = 24_000_000;

    /** Letters that are written from right to left */
    private const BACKWARDS = '/[\p{Arabic}\p{Hebrew}\p{Syriac}\p{Thaana}]/u';

    /** @var array<int,array{0:int,1:?int,2?:int}> where each object stands: a place in the file, the container that holds it if one does, and its generation */
    private array $places = [];

    /** @var array<int,mixed> */
    private array $read = [];

    /** @var array<int,array<int,mixed>> what each container of objects holds */
    private array $held = [];

    /** @var array<int,array> */
    private array $fonts = [];

    private array $trailer = [];

    private int $size;

    private ?Lock $lock = null;

    private function __construct(private string $data)
    {
        $this->size = strlen($data);
    }

    /** @return list<string> the text of each page @throws Unreadable */
    public static function pages(string $data, int $most = 5000): array
    {
        return self::open($data)->all($most);
    }

    /** @throws Unreadable */
    public static function open(string $data): self
    {
        $at = strpos(substr($data, 0, 2048), '%PDF-');
        if ($at === false) {
            throw new Unreadable('This is not a PDF, or it is damaged');
        }
        $pdf = new self($data);
        $pdf->find();

        return $pdf;
    }

    // ------------------------------------------------------------------ the parts of the file

    /** Goes through the whole file instead of trusting its table of places, which is wrong in many files */
    private function find(): void
    {
        $at = 0;
        $containers = [];
        while (preg_match('/(?<![0-9])(\d{1,9})[\x00\t\n\f\r ]+(\d{1,5})[\x00\t\n\f\r ]+obj\b|\btrailer\b/', $this->data, $m, PREG_OFFSET_CAPTURE, $at)) {
            $start = $m[0][1];
            $at = $start + strlen($m[0][0]);
            if ($m[0][0] === 'trailer') {
                $next = $at;
                $trailer = $this->value($next, 0);
                is_array($trailer) && $this->trailer = $this->dictionary($trailer) + $this->trailer;

                continue;
            }
            $number = (int) $m[1][0];
            $this->places[$number] = [$at, null, (int) $m[2][0]];
            // Over the stream, whose bytes may look like anything
            $next = $at;
            $value = $this->value($next, 0);
            $at = max($at, $next);
            if ($value instanceof Stream) {
                [$value->number, $value->generation] = [$number, (int) $m[2][0]];
                $type = $value->about['Type'] ?? null;
                if ($type === '/ObjStm') {
                    $containers[] = $number;
                } elseif ($type === '/XRef') {
                    $this->trailer = $value->about + $this->trailer;
                }
                if (strlen($value->raw) < 200_000) {
                    $this->read[$number] = $value;
                }
            }
        }
        if (isset($this->trailer['Encrypt'])) {
            $about = array_map($this->solid(...), $this->dictionary($this->trailer['Encrypt']));
            $about['CF'] = array_map(fn ($one) => array_map($this->solid(...), $this->dictionary($one)), is_array($about['CF'] ?? null) ? $about['CF'] : []);
            $id = $this->solid($this->trailer['ID'] ?? null);
            $id = is_array($id) ? $this->solid($id[0] ?? null) : null;
            $this->lock = Lock::open($about, $id instanceof Text ? $id->bytes : '') ?? throw new Unreadable('This PDF is locked with a password. Save it without one, and upload it again.');
        }
        foreach ($containers as $number) {
            $stream = $this->object($number);
            if (! $stream instanceof Stream) {
                continue;
            }
            $text = $this->plain($stream);
            $first = (int) ($stream->about['First'] ?? 0);
            $numbers = preg_split('/\s+/', trim(substr($text, 0, $first))) ?: [];
            for ($index = 0; $index + 1 < count($numbers); $index += 2) {
                $id = (int) $numbers[$index];
                // Written again later in the file means changed since
                if (isset($this->places[$id]) && $this->places[$id][1] === null && $this->places[$id][0] > $this->places[$number][0]) {
                    continue;
                }
                $this->places[$id] = [$first + (int) $numbers[$index + 1], $number];
                unset($this->read[$id]);
            }
            $this->held[$number] = [$text];
        }
    }

    private function dictionary(mixed $value): array
    {
        $value = $this->solid($value);

        return $value instanceof Stream ? $value->about : (is_array($value) && ! array_is_list($value) ? $value : []);
    }

    /** What a reference stands for */
    private function solid(mixed $value): mixed
    {
        for ($deep = 0; $value instanceof Reference; $deep++) {
            if ($deep > 20) {
                return null;
            }
            $value = $this->object($value->number);
        }

        return $value;
    }

    private function object(int $number): mixed
    {
        if (array_key_exists($number, $this->read)) {
            return $this->read[$number];
        }
        if (! isset($this->places[$number])) {
            return null;
        }
        [$at, $holder] = $this->places[$number];
        if ($holder === null) {
            $value = $this->value($at, 0);
            if ($value instanceof Stream) {
                [$value->number, $value->generation] = [$number, $this->places[$number][2] ?? 0];
                if (strlen($value->raw) > 200_000) {
                    // Read again when it is asked for again, rather than kept
                    return $value;
                }
            }

            return $this->read[$number] = $value;
        }
        $whole = $this->data;
        $size = $this->size;
        $this->data = $this->held[$holder][0] ?? '';
        $this->size = strlen($this->data);
        try {
            return $this->read[$number] = $this->value($at, 0);
        } finally {
            [$this->data, $this->size] = [$whole, $size];
        }
    }

    /** Reads one value. Names keep their stroke, texts stand in a Text, so that the two are never mixed up. */
    private function value(int &$at, int $deep): mixed
    {
        $at = $this->over($at);
        if ($at >= $this->size || $deep > self::DEEPEST) {
            return null;
        }
        $sign = $this->data[$at];
        if ($sign === '/') {
            $long = strcspn($this->data, "\0\t\n\f\r ()<>[]{}/%", $at + 1);
            $name = substr($this->data, $at + 1, $long);
            $at += $long + 1;

            return '/'.(str_contains($name, '#') ? preg_replace_callback('/#([0-9A-Fa-f]{2})/', fn ($m) => chr((int) hexdec($m[1])), $name) : $name);
        }
        if ($sign === '<' && ($this->data[$at + 1] ?? '') === '<') {
            $at += 2;
            $about = [];
            while (true) {
                $at = $this->over($at);
                if ($at >= $this->size || substr_compare($this->data, '>>', $at, 2) === 0) {
                    $at += 2;
                    break;
                }
                $was = $at;
                $key = $this->value($at, $deep + 1);
                if (! is_string($key) || $key === '' || $key[0] !== '/') {
                    // Damaged. What comes next may still be read.
                    $at <= $was && $at++;
                    if ($key === null) {
                        break;
                    }

                    continue;
                }
                $about[substr($key, 1)] = $this->value($at, $deep + 1);
            }
            $after = $this->over($at);
            if ($deep === 0 && substr_compare($this->data, 'stream', min($after, $this->size), 6) === 0) {
                return $this->stream($about, $after + 6, $at);
            }

            // An empty dictionary must not look like an empty list
            return $about === [] ? ['' => null] : $about;
        }
        if ($sign === '[') {
            $at++;
            $list = [];
            while (true) {
                $at = $this->over($at);
                if ($at >= $this->size || $this->data[$at] === ']') {
                    $at++;

                    return $list;
                }
                $was = $at;
                $list[] = $this->value($at, $deep + 1);
                $at <= $was && $at++;
            }
        }
        if ($sign === '(' || $sign === '<') {
            return new Text(self::text($this->data, $at));
        }
        if (preg_match('/\G(\d+)[\x00\t\n\f\r ]+(\d+)[\x00\t\n\f\r ]+R(?![A-Za-z])/', $this->data, $m, 0, $at)) {
            $at += strlen($m[0]);

            return new Reference((int) $m[1]);
        }
        $long = strcspn($this->data, "\0\t\n\f\r ()<>[]{}/%", $at);
        if ($long === 0) {
            $at++;

            return false;
        }
        $word = substr($this->data, $at, $long);
        if ($word === 'endobj' || $word === 'endstream') {
            return null;
        }
        $at += $long;

        return match (true) {
            is_numeric($word) => $word + 0,
            $word === 'true' => true,
            $word === 'null' => null,
            default => false,
        };
    }

    private function over(int $at): int
    {
        while (true) {
            $at += strspn($this->data, "\0\t\n\f\r ", $at);
            if ($at < $this->size && $this->data[$at] === '%') {
                $at += strcspn($this->data, "\r\n", $at);

                continue;
            }

            return $at;
        }
    }

    private function stream(array $about, int $start, int &$at): Stream
    {
        if (($this->data[$start] ?? '') === "\r") {
            $start++;
        }
        if (($this->data[$start] ?? '') === "\n") {
            $start++;
        }
        $long = $about['Length'] ?? null;
        if (! is_int($long) || $long < 0 || $start + $long > $this->size || ! preg_match('/\G\s*endstream/', $this->data, $m, 0, $start + $long)) {
            $end = strpos($this->data, 'endstream', min($start, $this->size));
            $long = ($end === false ? $this->size : $end) - $start;
        }
        $at = $start + $long;

        return new Stream($about, substr($this->data, $start, $long));
    }

    /** A text in round or in pointed brackets, as the bytes it stands for */
    private static function text(string $data, int &$at): string
    {
        if ($data[$at] === '<') {
            $end = strpos($data, '>', $at);
            $hex = preg_replace('/[^0-9A-Fa-f]/', '', substr($data, $at + 1, ($end === false ? strlen($data) : $end) - $at - 1));
            $at = $end === false ? strlen($data) : $end + 1;

            return (string) hex2bin(strlen($hex) % 2 ? $hex.'0' : $hex);
        }
        $at++;
        $text = '';
        $deep = 1;
        $size = strlen($data);
        while ($at < $size) {
            $long = strcspn($data, '()\\', $at);
            $text .= substr($data, $at, $long);
            $at += $long;
            if ($at >= $size) {
                break;
            }
            $sign = $data[$at++];
            if ($sign === '(') {
                $deep++;
                $text .= '(';
            } elseif ($sign === ')') {
                if (--$deep === 0) {
                    break;
                }
                $text .= ')';
            } else {
                $next = $data[$at++] ?? '';
                if (strspn($next, '01234567') === 1) {
                    $digits = $next.substr($data, $at, strspn($data, '01234567', $at, 2));
                    $at += strlen($digits) - 1;
                    $text .= chr((int) octdec($digits) & 255);
                } elseif ($next === "\r") {
                    ($data[$at] ?? '') === "\n" && $at++;
                } else {
                    $text .= ['n' => "\n", 'r' => "\r", 't' => "\t", 'b' => "\x08", 'f' => "\f", "\n" => ''][$next] ?? $next;
                }
            }
        }

        return $text;
    }

    /** What a stream holds, unpacked */
    private function plain(Stream $stream): string
    {
        $data = $this->lock !== null && $stream->number > 0 && ($stream->about['Type'] ?? null) !== '/XRef' ? $this->lock->read($stream->raw, $stream->number, $stream->generation) : $stream->raw;
        $filters = $this->solid($stream->about['Filter'] ?? $stream->about['F'] ?? null);
        $options = $this->solid($stream->about['DecodeParms'] ?? $stream->about['DP'] ?? null);
        $filters = is_array($filters) ? $filters : ($filters === null ? [] : [$filters]);
        $options = is_array($options) && array_is_list($options) ? $options : [$options];
        foreach ($filters as $index => $filter) {
            $filter = $this->solid($filter);
            $data = match ($filter) {
                '/FlateDecode', '/Fl' => self::inflate($data),
                '/LZWDecode', '/LZW' => self::lzw($data, (int) ($this->dictionary($options[$index] ?? null)['EarlyChange'] ?? 1)),
                '/ASCII85Decode', '/A85' => self::base85($data),
                '/ASCIIHexDecode', '/AHx' => (string) @hex2bin(substr($hex = preg_replace('/[^0-9A-Fa-f]/', '', strstr($data, '>', true) ?: $data), 0, strlen($hex) & ~1)),
                '/RunLengthDecode', '/RL' => self::runs($data),
                default => '',
            };
            $about = $this->dictionary($options[$index] ?? null);
            if (($about['Predictor'] ?? 1) > 9) {
                $data = self::rows($data, max(1, (int) ceil(((int) ($about['Colors'] ?? 1)) * ((int) ($about['BitsPerComponent'] ?? 8)) * ((int) ($about['Columns'] ?? 1)) / 8)), max(1, (int) (((int) ($about['Colors'] ?? 1)) * ((int) ($about['BitsPerComponent'] ?? 8)) / 8)));
            }
        }

        return $data;
    }

    /** As much as can be unpacked, up to a size that no page of text has */
    private static function inflate(string $data, int $most = 60_000_000): string
    {
        foreach ([ZLIB_ENCODING_DEFLATE, ZLIB_ENCODING_RAW] as $kind) {
            $unpack = @inflate_init($kind);
            $text = '';
            foreach (str_split($data, 32_768) as $piece) {
                $part = @inflate_add($unpack, $piece);
                if ($part === false) {
                    break;
                }
                $text .= $part;
                if (strlen($text) > $most) {
                    throw new Unreadable('This PDF unpacks to more than Socket reads');
                }
                if (inflate_get_status($unpack) === ZLIB_STREAM_END) {
                    break;
                }
            }
            if ($text !== '') {
                return $text;
            }
        }

        return '';
    }

    private static function rows(string $data, int $wide, int $step): string
    {
        $out = '';
        $above = str_repeat("\0", $wide);
        foreach (str_split($data, $wide + 1) as $row) {
            $kind = ord($row[0]);
            $row = str_pad(substr($row, 1), $wide, "\0");
            if ($kind === 2) {
                for ($at = 0; $at < $wide; $at++) {
                    $row[$at] = chr((ord($row[$at]) + ord($above[$at])) & 255);
                }
            } elseif ($kind !== 0) {
                for ($at = 0; $at < $wide; $at++) {
                    $left = $at >= $step ? ord($row[$at - $step]) : 0;
                    $up = ord($above[$at]);
                    $corner = $at >= $step ? ord($above[$at - $step]) : 0;
                    $guess = $left + $up - $corner;
                    $add = match ($kind) {
                        1 => $left,
                        3 => intdiv($left + $up, 2),
                        4 => abs($guess - $left) <= abs($guess - $up) && abs($guess - $left) <= abs($guess - $corner) ? $left : (abs($guess - $up) <= abs($guess - $corner) ? $up : $corner),
                        default => 0,
                    };
                    $row[$at] = chr((ord($row[$at]) + $add) & 255);
                }
            }
            $out .= $above = $row;
        }

        return $out;
    }

    private static function lzw(string $data, int $early): string
    {
        $table = $first = array_map(chr(...), range(0, 255)) + [256 => '', 257 => ''];
        $out = '';
        $bits = 9;
        $hold = $have = 0;
        $before = null;
        $next = 258;
        for ($at = 0, $size = strlen($data); $at < $size; $at++) {
            $hold = (($hold << 8) | ord($data[$at])) & 0xFFFFFF;
            $have += 8;
            if ($have < $bits) {
                continue;
            }
            $code = ($hold >> ($have - $bits)) & ((1 << $bits) - 1);
            $have -= $bits;
            if ($code === 256) {
                [$table, $next, $bits, $before] = [$first, 258, 9, null];

                continue;
            }
            if ($code === 257) {
                break;
            }
            $piece = $table[$code] ?? ($before === null ? '' : $before.$before[0]);
            $out .= $piece;
            if ($before !== null && $piece !== '' && $next < 4096) {
                $table[$next++] = $before.$piece[0];
            }
            $bits = match (true) {
                $next + $early > 2047 => 12, $next + $early > 1023 => 11, $next + $early > 511 => 10, default => 9
            };
            $before = $piece === '' ? null : $piece;
            if (strlen($out) > 60_000_000) {
                throw new Unreadable('This PDF unpacks to more than Socket reads');
            }
        }

        return $out;
    }

    private static function base85(string $data): string
    {
        $data = preg_replace('/\s+/', '', strstr($data, '~>', true) ?: $data);
        $data = str_replace('z', '!!!!!', str_starts_with($data, '<~') ? substr($data, 2) : $data);
        $out = '';
        foreach (str_split($data, 5) as $five) {
            $long = strlen($five);
            $number = 0;
            foreach (str_split(str_pad($five, 5, 'u')) as $sign) {
                $number = $number * 85 + ord($sign) - 33;
            }
            $out .= substr(pack('N', $number & 0xFFFFFFFF), 0, $long - 1);
        }

        return $out;
    }

    private static function runs(string $data): string
    {
        $out = '';
        for ($at = 0, $size = strlen($data); $at < $size;) {
            $long = ord($data[$at++]);
            if ($long === 128) {
                break;
            }
            if ($long < 128) {
                $out .= substr($data, $at, $long + 1);
                $at += $long + 1;
            } else {
                $out .= str_repeat($data[$at++] ?? '', 257 - $long);
            }
        }

        return $out;
    }

    // ------------------------------------------------------------------ pages

    /** @return list<array> */
    private function leaves(): array
    {
        $root = $this->dictionary($this->trailer['Root'] ?? null);
        $pages = [];
        $seen = [];
        $this->kids($root['Pages'] ?? null, [], $pages, $seen, 0);
        if ($pages === []) {
            // The way to the pages is damaged. They are still there.
            ksort($this->places);
            foreach (array_keys($this->places) as $number) {
                $about = $this->dictionary(new Reference($number));
                ($about['Type'] ?? null) === '/Page' && $pages[] = $about;
            }
        }
        if ($pages === []) {
            throw new Unreadable('This PDF has no pages that can be read');
        }

        return $pages;
    }

    /** @return list<string> the text of each page */
    public function all(int $most = 5000): array
    {
        $pages = $this->leaves();
        if (count($pages) > $most) {
            throw new Unreadable('This PDF has '.count($pages)." pages. Socket reads up to {$most}.");
        }
        $all = 0;
        $drawn = array_map(function (array $page) use (&$all) {
            $contents = $this->solid($page['Contents'] ?? null);
            $text = '';
            foreach ($contents instanceof Stream ? [$contents] : (is_array($contents) ? $contents : []) as $part) {
                $part = $this->solid($part);
                $part instanceof Stream && $text .= $this->plain($part)."\n";
                // More than this is a drawing. What is written on such a page mostly stands at its beginning or not at all.
                if (strlen($text) > self::PAGE) {
                    $text = substr($text, 0, self::PAGE);
                    break;
                }
            }
            if (($all += strlen($text)) > 200_000_000) {
                throw new Unreadable('This PDF unpacks to more than Socket reads');
            }

            Reader::room(1, 1);

            return $this->draw($text, $this->dictionary($page['Resources'] ?? null), [1, 0, 0, 1, 0, 0], 0);
        }, $pages);
        $sizes = [];
        foreach ($drawn as $pieces) {
            foreach ($pieces as [, , , $size, $text]) {
                $sizes[(string) round($size, 1)] = ($sizes[(string) round($size, 1)] ?? 0) + strlen($text);
            }
        }
        arsort($sizes);
        $usual = (float) (array_key_first($sizes) ?? 10);

        return array_map(fn ($pieces) => self::written($pieces, $usual), $drawn);
    }

    /** A PDF of its own with some of the pages, for a model that reads what was scanned. $from counts from 0. */
    public function part(int $from, int $many): string
    {
        $file = "%PDF-1.7\n%\xE2\xE3\xCF\xD3\n";
        $places = $numbers = $wait = $kids = [];
        $next = 3;
        $write = function (int $number, string $body) use (&$file, &$places) {
            $places[$number] = strlen($file);
            $file .= "{$number} 0 obj\n{$body}\nendobj\n";
        };
        $new = function (int $old) use (&$numbers, &$wait, &$next): int {
            if (! isset($numbers[$old])) {
                $numbers[$old] = $next++;
                $wait[] = $old;
            }

            return $numbers[$old];
        };
        foreach (array_slice($this->leaves(), $from, $many) as $page) {
            $kids[] = $number = $next++;
            $keep = array_intersect_key($page, ['Contents' => 1, 'Resources' => 1, 'MediaBox' => 1, 'CropBox' => 1, 'Rotate' => 1]);
            $write($number, $this->shown(['Type' => '/Page', 'Parent' => '/@'] + $keep, $new, null));
        }
        while (($old = array_shift($wait)) !== null) {
            $value = $this->object($old);
            $write($numbers[$old], $this->shown($value, $new, ($this->places[$old][1] ?? null) === null ? $old : null));
            if ($value instanceof Stream) {
                unset($this->read[$old]);
            }
        }
        $write(1, '<< /Type /Catalog /Pages 2 0 R >>');
        $write(2, '<< /Type /Pages /Count '.count($kids).' /Kids ['.implode(' ', array_map(fn ($number) => "{$number} 0 R", $kids)).'] >>');
        $start = strlen($file);
        ksort($places);
        $file .= "xref\n0 {$next}\n0000000000 65535 f \n";
        foreach ($places as $place) {
            $file .= sprintf("%010d 00000 n \n", $place);
        }

        return $file."trailer\n<< /Size {$next} /Root 1 0 R >>\nstartxref\n{$start}\n%%EOF\n";
    }

    /** A value, written as a PDF has it. $own is the object it stands in, when its texts were locked with that. */
    private function shown(mixed $value, \Closure $new, ?int $own): string
    {
        if ($value instanceof Reference) {
            return isset($this->places[$value->number]) ? $new($value->number).' 0 R' : 'null';
        }
        if ($value instanceof Text) {
            return '<'.bin2hex($this->lock !== null && $own !== null ? $this->lock->read($value->bytes, $own, $this->places[$own][2] ?? 0) : $value->bytes).'>';
        }
        if ($value instanceof Stream) {
            $raw = $this->lock !== null && $value->number > 0 ? $this->lock->read($value->raw, $value->number, $value->generation) : $value->raw;

            return $this->shown(['Length' => strlen($raw)] + $value->about, $new, $own)."\nstream\n{$raw}\nendstream";
        }
        if (is_array($value)) {
            if (array_is_list($value)) {
                return '['.implode(' ', array_map(fn ($one) => $this->shown($one, $new, $own), $value)).']';
            }
            $text = '<<';
            foreach ($value as $name => $one) {
                // The way back up would bring the whole file along
                if ($name !== '' && $name !== 'StructParent' && $name !== 'StructParents' && ($name !== 'Parent' || $one === '/@')) {
                    $text .= ' '.$this->shown("/{$name}", $new, $own).' '.($one === '/@' ? '2 0 R' : $this->shown($one, $new, $own));
                }
            }

            return $text.' >>';
        }

        return match (true) {
            $value === null => 'null',
            is_bool($value) => $value ? 'true' : 'false',
            is_int($value) => (string) $value,
            is_float($value) => rtrim(rtrim(sprintf('%.6F', $value), '0'), '.'),
            default => '/'.preg_replace_callback('/[^!-~]|[\x23()<>\[\]{}\/%]/', fn ($m) => sprintf('#%02X', ord($m[0])), substr((string) $value, 1)),
        };
    }

    private function kids(mixed $node, array $from, array &$pages, array &$seen, int $deep): void
    {
        if ($node instanceof Reference) {
            if (isset($seen[$node->number])) {
                return;
            }
            $seen[$node->number] = true;
        }
        $about = $this->dictionary($node);
        if ($about === [] || $deep > self::DEEPEST) {
            return;
        }
        $from = array_intersect_key($about, ['Resources' => 1, 'MediaBox' => 1, 'CropBox' => 1, 'Rotate' => 1]) + $from;
        $kids = $this->solid($about['Kids'] ?? null);
        if (is_array($kids)) {
            foreach ($kids as $kid) {
                $this->kids($kid, $from, $pages, $seen, $deep + 1);
            }
        } else {
            $pages[] = $about + $from;
        }
    }

    // ------------------------------------------------------------------ what is drawn

    private static function times(array $a, array $b): array
    {
        return [
            $a[0] * $b[0] + $a[1] * $b[2], $a[0] * $b[1] + $a[1] * $b[3],
            $a[2] * $b[0] + $a[3] * $b[2], $a[2] * $b[1] + $a[3] * $b[3],
            $a[4] * $b[0] + $a[5] * $b[2] + $b[4], $a[4] * $b[1] + $a[5] * $b[3] + $b[5],
        ];
    }

    /** @return list<array{0:float,1:float,2:float,3:float,4:string}> x, y, where it ends, its size, and the text */
    private function draw(string $code, array $resources, array $world, int $deep): array
    {
        $fonts = $this->dictionary($resources['Font'] ?? null);
        $forms = $this->dictionary($resources['XObject'] ?? null);
        $state = ['font' => null, 'size' => 0.0, 'char' => 0.0, 'word' => 0.0, 'wide' => 1.0, 'lead' => 0.0, 'rise' => 0.0, 'world' => $world, 'hidden' => false];
        $kept = [];
        $line = $matrix = [1, 0, 0, 1, 0, 0];
        $stack = $pieces = [];
        $at = $marks = 0;
        $said = null;
        $size = strlen($code);
        $number = function (int $back) use (&$stack): float {
            $one = $stack[count($stack) - $back] ?? null;

            return is_numeric($one) ? (float) $one : 0.0;
        };
        $show = function (string $bytes) use (&$state, &$matrix, &$pieces) {
            if ($state['font'] === null) {
                return;
            }
            [$text, $wide, $count, $spaces] = $this->spoken($state['font'], $bytes);
            $far = ($wide * $state['size'] + $count * $state['char'] + $spaces * $state['word']) * $state['wide'];
            $place = self::times([$state['size'] * $state['wide'], 0, 0, $state['size'], 0, $state['rise']], self::times($matrix, $state['world']));
            $matrix = self::times([1, 0, 0, 1, $far, 0], $matrix);
            $end = self::times($matrix, $state['world']);
            // A letter's size on the page, also where the page was turned
            $tall = hypot($place[2], $place[3]);
            if ($text === '' || count($pieces) >= 100_000) {
                return;
            }
            $pieces[] = [$place[4], $place[5], $end[4], $tall, $text];
            count($pieces) % 1000 === 0 && Reader::room(1, 1);
        };
        while (true) {
            $at += strspn($code, "\0\t\n\f\r ", $at);
            if ($at >= $size) {
                break;
            }
            $sign = $code[$at];
            if ($sign === '%') {
                $at += strcspn($code, "\r\n", $at);
            } elseif ($sign === '(' || ($sign === '<' && ($code[$at + 1] ?? '') !== '<')) {
                $stack[] = new Text(self::text($code, $at));
            } elseif ($sign === '[') {
                $stack[] = '[';
                $at++;
            } elseif ($sign === ']') {
                $at++;
                $list = [];
                while ($stack !== [] && ($one = array_pop($stack)) !== '[') {
                    $list[] = $one;
                }
                $stack[] = array_reverse($list);
            } elseif ($sign === '/') {
                $long = strcspn($code, "\0\t\n\f\r ()<>[]{}/%", $at + 1);
                $stack[] = substr($code, $at, $long + 1);
                $at += $long + 1;
            } elseif ($sign === '<' || $sign === '>') {
                $at += 2;
            } else {
                $long = strcspn($code, "\0\t\n\f\r ()<>[]{}/%", $at);
                if ($long === 0) {
                    $at++;

                    continue;
                }
                $word = substr($code, $at, $long);
                $at += $long;
                if (is_numeric($word)) {
                    $stack[] = $word;

                    continue;
                }
                switch ($word) {
                    case 'q': count($kept) < 500 && $kept[] = $state;
                        break;
                    case 'Q': $state = array_pop($kept) ?? $state;
                        break;
                    case 'cm': $state['world'] = self::times([$number(6), $number(5), $number(4), $number(3), $number(2), $number(1)], $state['world']);
                        break;
                    case 'BT': $line = $matrix = [1, 0, 0, 1, 0, 0];
                        break;
                    case 'Tf':
                        $name = $stack[count($stack) - 2] ?? '';
                        $state['font'] = is_string($name) ? $this->font($fonts[substr($name, 1)] ?? null) : null;
                        $state['size'] = $number(1);
                        break;
                    case 'Tc': $state['char'] = $number(1);
                        break;
                    case 'Tw': $state['word'] = $number(1);
                        break;
                    case 'Tz': $state['wide'] = $number(1) / 100;
                        break;
                    case 'TL': $state['lead'] = $number(1);
                        break;
                    case 'Ts': $state['rise'] = $number(1);
                        break;
                    case 'Tm': $line = $matrix = [$number(6), $number(5), $number(4), $number(3), $number(2), $number(1)];
                        break;
                    case 'TD':
                        $state['lead'] = -$number(1);
                        $line = $matrix = self::times([1, 0, 0, 1, $number(2), $number(1)], $line);
                        break;
                    case 'Td': $line = $matrix = self::times([1, 0, 0, 1, $number(2), $number(1)], $line);
                        break;
                    case 'T*': $line = $matrix = self::times([1, 0, 0, 1, 0, -$state['lead']], $line);
                        break;
                    case "'":
                    case '"':
                        if ($word === '"') {
                            [$state['word'], $state['char']] = [$number(3), $number(2)];
                        }
                        $line = $matrix = self::times([1, 0, 0, 1, 0, -$state['lead']], $line);
                        // no break
                    case 'Tj':
                        $text = end($stack);
                        $text instanceof Text && $show($text->bytes);
                        break;
                    case 'TJ':
                        foreach (is_array($list = end($stack)) ? $list : [] as $one) {
                            if ($one instanceof Text) {
                                $show($one->bytes);
                            } elseif (is_numeric($one)) {
                                $matrix = self::times([1, 0, 0, 1, -$one / 1000 * $state['size'] * $state['wide'], 0], $matrix);
                            }
                        }
                        break;
                    case 'Do':
                        $name = end($stack);
                        $form = is_string($name) ? $this->solid($forms[substr($name, 1)] ?? null) : null;
                        if ($form instanceof Stream && ($form->about['Subtype'] ?? null) === '/Form' && $deep < 12 && count($pieces) < 200_000) {
                            $turn = $this->solid($form->about['Matrix'] ?? null);
                            $turn = is_array($turn) && count($turn) === 6 ? array_map(fn ($one) => (float) $this->solid($one), $turn) : [1, 0, 0, 1, 0, 0];
                            array_push($pieces, ...$this->draw($this->plain($form), $this->dictionary($form->about['Resources'] ?? null) ?: $resources, self::times($turn, $state['world']), $deep + 1));
                        }
                        break;
                    case 'BMC': $marks++;
                        break;
                    case 'BDC':
                        $marks++;
                        $name = array_search('/ActualText', $stack, true);
                        if ($said === null && $name !== false && ($stack[$name + 1] ?? null) instanceof Text) {
                            $said = [$marks, count($pieces), Letters::text($stack[$name + 1]->bytes)];
                        }
                        break;
                    case 'EMC':
                        if ($said !== null && $said[0] === $marks) {
                            $drawn = array_splice($pieces, $said[1]);
                            if ($drawn !== []) {
                                // What the file says these signs mean, in place of the signs
                                $text = preg_match(self::BACKWARDS, $said[2]) ? self::turned($said[2]) : $said[2];
                                $pieces[] = [min(array_column($drawn, 0)), $drawn[0][1], max(array_column($drawn, 2)), max(array_column($drawn, 3)), $text];
                            }
                            $said = null;
                        }
                        $marks = max(0, $marks - 1);
                        break;
                    case 'BI':
                        // A picture within the page: over its bytes
                        $at = preg_match('/\sEI(?=[\s]|$)/', $code, $m, PREG_OFFSET_CAPTURE, $at) ? $m[0][1] + strlen($m[0][0]) : $size;
                        break;
                }
                $stack = [];
            }
            if (count($stack) > 20_000) {
                $stack = [];
            }
        }

        return $pieces;
    }

    /** The pieces as lines and paragraphs, with a mark before what is written larger than the rest */
    private static function written(array $pieces, float $usual): string
    {
        $lines = [];
        $row = [];
        foreach ($pieces as $piece) {
            // What stands at one height and was drawn in one go is a line, whatever the order
            if ($row !== [] && abs($piece[1] - $row[0][1]) > 0.45 * max($piece[3], $row[0][3], 1.0)) {
                $lines[] = self::line($row);
                $row = [];
            }
            $row[] = $piece;
        }
        $row === [] || $lines[] = self::line($row);
        $out = '';
        $before = null;
        foreach ($lines as $line) {
            $text = trim(preg_replace('/[ \x{00A0}]+/u', ' ', $line['text']) ?? $line['text']);
            if (preg_match(self::BACKWARDS, $text)) {
                $text = self::forwards($text);
            }
            if ($text === '') {
                continue;
            }
            $big = $line['size'] / max($usual, 1);
            $mark = $big > 1.15 && mb_strlen($text) < 200 && preg_match('/\pL/u', $text) ? ($big > 1.7 ? '# ' : ($big > 1.35 ? '## ' : '### ')) : '';
            if ($before !== null) {
                $fall = $before['y'] - $line['y'];
                if ($mark !== '' && $before['mark'] === $mark && $fall > 0 && $fall < 1.7 * $line['size']) {
                    // A heading over more than one line
                    $out .= (str_ends_with($out, '-') ? '' : ' ').$text;
                    $before = $line + ['mark' => $mark];

                    continue;
                }
                $apart = $mark !== '' || $before['mark'] !== '' || $fall < 0 || ($fall > 1.65 * max($line['size'], $before['size']) && ! (str_contains($text, "\t") && str_contains($before['text'], "\t") && $fall < 4 * $line['size']));
                if (! $apart && preg_match('/\pL-$/u', $out) && preg_match('/^\p{Ll}/u', $text)) {
                    // A word that was cut at the end of the line
                    $out = substr($out, 0, -1).$text;
                    $before = $line + ['mark' => $mark];

                    continue;
                }
                $out .= $apart ? "\n\n" : "\n";
            }
            $out .= $mark.$text;
            $before = $line + ['mark' => $mark];
        }

        return $out;
    }

    private static function turned(string $text): string
    {
        return implode('', array_reverse(preg_split('/(?=\P{M})/u', $text, -1, PREG_SPLIT_NO_EMPTY) ?: []));
    }

    /** A page holds its letters as they stand from left to right. This gives them in the order they are read. */
    private static function forwards(string $line): string
    {
        $turn = self::turned(...);
        $back = '[\p{Arabic}\p{Hebrew}\p{Syriac}\p{Thaana}]';
        if (preg_match_all('/'.$back.'/u', $line) * 2 < preg_match_all('/\pL/u', $line)) {
            return (string) preg_replace_callback("/{$back}(?:[^\\p{L}\\p{N}\\t]*{$back})*/u", fn ($m) => $turn($m[0]), $line);
        }
        // Most of it runs from right to left. Numbers and words of other scripts keep their own direction.
        $turned = $turn($line);

        return (string) preg_replace_callback("/(?!{$back})[\\p{L}\\p{N}](?:[^\\s]*(?!{$back})[\\p{L}\\p{N}])?/u", fn ($m) => preg_match('/'.$back.'/u', $m[0]) ? $m[0] : $turn($m[0]), $turned);
    }

    /** @param list<array> $row pieces at one height */
    private static function line(array $row): array
    {
        usort($row, fn ($a, $b) => $a[0] <=> $b[0]);
        $line = ['x' => $row[0][0], 'y' => $row[0][1], 'end' => $row[0][0], 'size' => 0.0, 'text' => ''];
        $before = null;
        foreach ($row as $piece) {
            [$x, , $end, $size, $text] = $piece;
            $tall = max($size, 1.0);
            // The same drawn twice with next to no distance is how some programs write bold
            if ($before !== null && $before[4] === $text && abs($x - $before[0]) < 0.3 * $tall && abs($end - $before[2]) < 0.3 * $tall && trim($text) !== '' && $end - $x > 0.35 * $tall) {
                continue;
            }
            $gap = $x - $line['end'];
            $line['text'] .= ($before !== null && $gap > 0.17 * $tall ? ($gap > 1.4 * $tall ? "\t" : ' ') : '').$text;
            $line['end'] = max($line['end'], $end);
            trim($text) === '' || $line['size'] = max($line['size'], $size);
            $before = $piece;
        }
        $line['text'] = (string) preg_replace('/ *\t[ \t]*/', "\t", $line['text']);

        return $line;
    }

    // ------------------------------------------------------------------ letters

    private function font(mixed $given): ?array
    {
        $key = $given instanceof Reference ? $given->number : null;
        if ($key !== null && isset($this->fonts[$key])) {
            return $this->fonts[$key];
        }
        $about = $this->dictionary($given);
        if ($about === []) {
            return null;
        }
        $font = ['two' => false, 'map' => [], 'ones' => [], 'widths' => [], 'usual' => 0.5, 'scale' => 0.001];
        $to = $this->solid($about['ToUnicode'] ?? null);
        $to instanceof Stream && $font = Letters::map($this->plain($to)) + $font;
        if (($about['Subtype'] ?? null) === '/Type0') {
            $inner = $this->dictionary(($this->solid($about['DescendantFonts'] ?? null) ?? [])[0] ?? null);
            $font['two'] = true;
            $font['usual'] = (float) ($this->solid($inner['DW'] ?? null) ?? 1000) / 1000;
            $list = $this->solid($inner['W'] ?? null);
            for ($at = 0, $list = is_array($list) ? array_values($list) : []; $at < count($list);) {
                $first = (int) $this->solid($list[$at]);
                $next = $this->solid($list[$at + 1] ?? null);
                if (is_array($next)) {
                    foreach (array_values($next) as $index => $wide) {
                        $font['widths'][$first + $index] = (float) $this->solid($wide) / 1000;
                    }
                    $at += 2;
                } else {
                    for ($code = $first, $last = min((int) $next, $first + 70_000); $code <= $last; $code++) {
                        $font['widths'][$code] = (float) $this->solid($list[$at + 2] ?? 0) / 1000;
                    }
                    $at += 3;
                }
            }
            if ($font['map'] === []) {
                $encoding = $this->solid($about['Encoding'] ?? null);
                // Codes that are Unicode themselves can be read without a map. Bare numbers of glyphs cannot.
                $font['unicode'] = is_string($encoding) && preg_match('/UCS2|UTF16/', $encoding) === 1;
            }
        } else {
            $scale = 0.001;
            if (($about['Subtype'] ?? null) === '/Type3') {
                $matrix = $this->solid($about['FontMatrix'] ?? null);
                $scale = is_array($matrix) ? abs((float) $this->solid($matrix[0] ?? 0.001)) : 0.001;
            }
            $first = (int) ($this->solid($about['FirstChar'] ?? null) ?? 0);
            foreach (is_array($widths = $this->solid($about['Widths'] ?? null)) ? array_values($widths) : [] as $index => $wide) {
                $font['widths'][$first + $index] = (float) $this->solid($wide) * $scale;
            }
            $encoding = $this->solid($about['Encoding'] ?? null);
            $changes = is_array($encoding) ? $this->solid($encoding['Differences'] ?? null) : null;
            $base = is_array($encoding) ? $this->solid($encoding['BaseEncoding'] ?? null) : $encoding;
            $font['ones'] = Letters::ones(is_string($base) ? substr($base, 1) : '', is_string($called = $this->solid($about['BaseFont'] ?? null)) ? $called : '');
            $code = 0;
            foreach (is_array($changes) ? $changes : [] as $one) {
                $one = $this->solid($one);
                if (is_int($one) || is_float($one)) {
                    $code = (int) $one;
                } elseif (is_string($one)) {
                    $letter = Letters::named(substr($one, 1));
                    $letter === null || $font['ones'][$code] = $letter;
                    $code++;
                }
            }
        }

        return $key === null ? $font : $this->fonts[$key] = $font;
    }

    /** @return array{0:string,1:float,2:int,3:int} the text, how wide it is, how many letters, and how many of them are spaces */
    private function spoken(array $font, string $bytes): array
    {
        $text = '';
        $wide = 0.0;
        $count = $spaces = 0;
        $step = $font['step'] ?? ($font['two'] ? 2 : 1);
        for ($at = 0, $size = strlen($bytes); $at < $size;) {
            $long = $step;
            if (isset($font['short']) && isset($font['short'][ord($bytes[$at])])) {
                $long = 1;
            }
            $raw = substr($bytes, $at, $long);
            $at += $long;
            $code = strlen($raw) === 1 ? ord($raw) : (int) hexdec(bin2hex($raw));
            $letter = $font['map'][$code] ?? null;
            if ($letter === null) {
                $letter = $font['two'] ? (($font['unicode'] ?? false) ? (string) @mb_convert_encoding($raw, 'UTF-8', 'UTF-16BE') : '') : ($font['ones'][$code] ?? '');
            }
            $text .= $letter;
            $wide += $font['widths'][$code] ?? $font['usual'];
            $count++;
            $long === 1 && $code === 32 && $spaces++;
        }

        return [strtr($text, ["\u{00AD}" => '', "\0" => '']), $wide, $count, $spaces];
    }
}
