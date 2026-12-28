<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Keys;
use Socket\Core\Ai\Settings;
use Socket\Core\Fail;

/** Makes text of a file, page by page. What cannot be read as text is given to a model, a few pages at a time. */
final class Reader
{
    public const TYPES = [
        '.pdf' => 'application/pdf', '.txt' => 'text/plain', '.md' => 'text/markdown',
        '.docx' => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xlsx' => 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.pptx' => 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        '.png' => 'image/png', '.jpg' => 'image/jpeg', '.jpeg' => 'image/jpeg', '.webp' => 'image/webp', '.gif' => 'image/gif',
    ];

    /** The ways to read. The names of the full edition's own readers mean "text" here. */
    public const WAYS = ['auto', 'text', 'model'];

    private const SAME = ['fitz' => 'text', 'pdfplumber' => 'text', 'opendataloader' => 'text'];

    private const TOGETHER = 4;

    public function __construct(private Settings $settings, private Keys $keys) {}

    /** @throws Fail for a way that this edition does not have */
    public static function way(mixed $way): ?string
    {
        if ($way === null || $way === '') {
            return null;
        }
        $way = is_string($way) ? self::SAME[$way] ?? $way : '';
        if (! in_array($way, self::WAYS, true)) {
            throw new Fail(400, 'bad_request', in_array($way, ['mistral', 'paddleocr', 'lighton', 'llamaparse'], true)
                ? "This edition reads scanned pages with a model that you have a key for: extraction_model 'model'. It does not know '{$way}'."
                : "Invalid extraction_model '".mb_strcut($way, 0, 50)."'. Valid options: ".implode(', ', self::WAYS));
        }

        return $way;
    }

    /** @return ?string what is wrong with a file of this name, or null */
    public static function wrong(string $name): ?string
    {
        $end = strtolower(preg_match('/\.[^.\/\\\\]+$/D', $name, $m) ? $m[0] : '');

        return match (true) {
            isset(self::TYPES[$end]) => null,
            in_array($end, ['.xls', '.doc', '.ppt'], true) => "Unsupported file type '{$end}'. Save the file as {$end}x, and upload it again.",
            default => "Unsupported file type '".mb_strcut($end, 0, 20)."'. Supported: ".implode(', ', array_keys(self::TYPES)),
        };
    }

    /**
     * @param  array{pages?:list<string>,wait?:list<int>}  $sofar  where an earlier turn stopped
     * @param  \Closure():bool  $goOn
     * @param  \Closure(array):bool  $note  keeps what is read so far; false when the time of this turn is over
     * @return ?array{pages:list<string>,by:string,seen:int} null when there is more to read in another turn
     */
    public function read(string $data, string $end, string $way, array $sofar, \Closure $goOn, \Closure $note): ?array
    {
        $end = strtolower($end);
        if ($end === '.txt' || $end === '.md') {
            return ['pages' => [trim(Plain::of($data))], 'by' => 'text', 'seen' => 0];
        }
        if (in_array($end, ['.docx', '.xlsx', '.pptx'], true)) {
            self::room(strlen($data), 6);

            return ['pages' => array_map(Plain::clean(...), Office::read($data, substr($end, 1))), 'by' => 'text', 'seen' => 0];
        }
        if ($end !== '.pdf') {
            self::room(strlen($data), 4);
            [$data, $type] = Picture::fit($data);

            return ['pages' => (new Eyes($this->settings, $this->keys))->read($data, $type, 1, microtime(true) + 150, $goOn), 'by' => 'model', 'seen' => 1];
        }
        self::room(strlen($data), 3);
        $pdf = Pdf::open($data);
        $pages = $sofar['pages'] ?? array_map(Plain::clean(...), $pdf->all());
        $wait = $sofar['wait'] ?? match ($way) {
            'model' => array_keys($pages),
            'text' => [],
            default => $this->scanned($pages),
        };
        if ($wait === []) {
            return trim(implode('', $pages)) === '' ? throw new Unreadable('This PDF holds pictures of pages and no text. Read it with a model: extraction method "model".') : ['pages' => $pages, 'by' => 'text', 'seen' => 0];
        }
        $eyes = new Eyes($this->settings, $this->keys);
        $most = count($wait);
        while ($wait !== []) {
            // Pages that lie next to each other go together
            $some = [$wait[0]];
            while (count($some) < self::TOGETHER && ($wait[count($some)] ?? null) === end($some) + 1) {
                $some[] = $wait[count($some)];
            }
            $read = $eyes->read($pdf->part($some[0], count($some)), 'application/pdf', count($some), microtime(true) + 170, $goOn);
            foreach ($some as $at => $page) {
                $pages[$page] = Plain::clean($read[$at]);
            }
            $wait = array_slice($wait, count($some));
            if (! $note(['pages' => $pages, 'wait' => $wait, 'seen' => ($sofar['seen'] ?? 0) + $most - count($wait)]) && $wait !== []) {
                return null;
            }
        }

        return ['pages' => $pages, 'by' => 'model', 'seen' => ($sofar['seen'] ?? 0) + $most];
    }

    /** @param list<string> $pages @return list<int> the pages that a model has to look at */
    private function scanned(array $pages): array
    {
        $empty = array_keys(array_filter($pages, fn ($page) => mb_strlen(preg_replace('/\s+/u', '', $page) ?? $page) < 12));
        if ($empty === []) {
            return [];
        }
        try {
            $this->keys->for((string) $this->settings->get('VISION_MODEL'));
        } catch (Fail $fail) {
            if (count($empty) < count($pages)) {
                // Most of it could be read. An empty page is no reason to refuse the rest.
                return [];
            }
            throw new Unreadable("This PDF holds pictures of pages and no text, so a model has to read it. {$fail->getMessage()}");
        }

        return $empty;
    }

    /** How many bytes PHP may still take */
    public static function left(): int
    {
        $limit = trim((string) ini_get('memory_limit'));
        $most = (int) $limit * (['k' => 1024, 'm' => 1_048_576, 'g' => 1_073_741_824][strtolower(substr($limit, -1))] ?? 1);

        return $most <= 0 ? PHP_INT_MAX : max(0, $most - memory_get_usage() - 16_000_000);
    }

    /** Says so before PHP runs out of memory, which nobody could catch */
    public static function room(int $size, int $times): void
    {
        if ($size * $times > self::left()) {
            throw new Unreadable('This file is too large for the memory that PHP may use on this server ('.ini_get('memory_limit').'). Raise memory_limit in your hosting control panel, or divide the file.');
        }
    }
}
