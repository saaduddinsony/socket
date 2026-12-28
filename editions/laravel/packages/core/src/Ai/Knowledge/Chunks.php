<?php

namespace Socket\Core\Ai\Knowledge;

/** Cuts a document into pieces of a like size, where it has its own breaks: headings, paragraphs, lines, sentences, words */
final class Chunks
{
    /**
     * About how many tokens a text is to a model. The models' own tables are megabytes, and differ from one to the next.
     */
    public static function tokens(string $text): int
    {
        if ($text === '') {
            return 0;
        }
        $count = fn (string $what) => (int) @preg_match_all($what, $text);
        if (preg_match('/[^\x00-\x7F]/', $text) !== 1) {
            return $count('/[A-Za-z]{1,7}|\d{1,3}|[^\sA-Za-z\d]{1,2}|\n+/');
        }

        return $count('/[A-Za-z]{1,7}|\d{1,3}|[^\s\pL\pM\pN]{1,2}|\n+/u')
            + $count('/[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}]/u')
            + $count('/(?:(?![A-Za-z\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}])[\pL\pM]){1,3}/u');
    }

    /**
     * @return list<array{text:string,start:int,end:int,tokens:int,headers:list<string>}> start and end count letters from the start of the document
     */
    public static function cut(string $text, int $size, int $overlap): array
    {
        $size = max(50, $size);
        $overlap = max(0, min($overlap, intdiv($size, 2)));
        $parts = self::parts($text, $size);
        $chunks = [];
        $from = null;
        $held = 0;
        $headers = $path = [];
        $table = $inside = null;
        $letters = $counted = 0;
        $last = 0;
        $bare = true;
        $end = function () use (&$chunks, &$from, &$last, &$held, &$headers, &$inside, &$letters, &$counted, $text) {
            $piece = substr($text, $from, $last - $from);
            $lead = strlen($piece) - strlen(ltrim($piece));
            $start = $from + $lead;
            // Letters are counted on from the last place, since a document may be long
            if ($start < $counted) {
                $letters -= mb_strlen(substr($text, $start, $counted - $start));
            } else {
                $letters += mb_strlen(substr($text, $counted, $start - $counted));
            }
            $counted = $start;
            $piece = rtrim(substr($piece, $lead));
            if ($piece !== '') {
                // A table that goes on from the piece before is no use without the names of its columns
                $whole = $inside === null ? $piece : $inside."\n".$piece;
                $chunks[] = ['text' => $whole, 'start' => $letters, 'end' => $letters + mb_strlen($piece), 'tokens' => self::tokens($whole), 'headers' => $headers];
            }
            $held = 0;
        };
        foreach ($parts as $at => [$start, $stop, $tokens, $level]) {
            $break = $from !== null && ($held + $tokens > $size || ($level > 0 && $held > $size / ($level < 3 ? 4 : 2)));
            if ($break) {
                $end();
                $from = null;
                if ($level === 0 && $overlap > 0) {
                    $from = self::back($text, $start, $overlap, $parts, $at);
                    $held = self::tokens(substr($text, $from, $start - $from));
                }
            }
            $line = substr($text, $start, $stop - $start);
            $row = str_starts_with($line, '|');
            if (! $row) {
                $table = null;
            } elseif ($table === null) {
                $table = preg_match('/^(\|[^\n]*\n\|[ :|-]+\|)/', substr($text, $start, 5_000), $m) ? $m[1] : '';
            }
            if ($level > 0) {
                $path = array_filter($path, fn ($known) => $known < $level, ARRAY_FILTER_USE_KEY);
                $path[$level] = trim(ltrim(trim($line), '#'));
            }
            $break && $bare = true;
            if ($bare) {
                // Headings that follow each other all stand above the first text
                $headers = array_values($path);
                $bare = $level > 0;
            }
            if ($break) {
                // The overlap would tear a row in two
                $inside = $row && $table !== null && $table !== '' && ! str_starts_with($line, $table) ? $table : null;
                if ($inside !== null) {
                    [$from, $held] = [null, 0];
                }
            }
            $from ??= $start;
            $held += $tokens;
            $last = $stop;
        }
        $from !== null && $end();

        return $chunks;
    }

    /** Where the overlap with the piece before begins: at a sentence, or else at a word */
    private static function back(string $text, int $start, int $overlap, array $parts, int $at): int
    {
        $from = $parts[$at - 1][0];
        $before = substr($text, $from, $start - $from);
        if (self::tokens($before) <= $overlap) {
            return $from;
        }
        $words = preg_split('/(?<=\s)/u', $before) ?: [];
        $long = $tokens = 0;
        $sentence = null;
        while ($words !== []) {
            $word = array_pop($words);
            $tokens += self::tokens($word);
            if ($tokens > $overlap) {
                break;
            }
            $long += strlen($word);
            if ($words !== [] && preg_match('/[.!?。！？…]["”’)]?\s+$/u', end($words))) {
                $sentence = $long;
            }
        }

        return $start - ($sentence ?? $long);
    }

    /** @return list<array{0:int,1:int,2:int,3:int}> where each part begins and ends, its tokens, and its level if it is a heading */
    private static function parts(string $text, int $size): array
    {
        $parts = [];
        $at = 0;
        foreach (preg_split('/(?<=\n)(?=[ \t]*\n)|(?=^\#{1,6}[ \t])/m', $text) ?: [] as $block) {
            $level = preg_match('/^(\#{1,6})[ \t]/', $block, $m) ? strlen($m[1]) : 0;
            if ($level > 0) {
                // The text right below a heading is no part of it
                $line = strcspn($block, "\n");
                $parts[] = [$at, $at + $line, self::tokens(substr($block, 0, $line)), $level];
                $at += $line;
                $block = substr($block, $line);
            }
            if (trim($block) !== '') {
                self::split($parts, $block, $at, $size, 0);
            }
            $at += strlen($block);
        }

        return $parts;
    }

    private static function split(array &$parts, string $block, int $at, int $size, int $way): void
    {
        $lead = strlen($block) - strlen(ltrim($block, "\n"));
        $tokens = self::tokens($block);
        if ($tokens <= $size) {
            $parts[] = [$at + $lead, $at + strlen($block), $tokens, 0];

            return;
        }
        $pieces = match ($way) {
            0 => preg_split('/(?<=\n)/', $block),
            1 => preg_split('/(?<=[.!?。！？…])(?=\s)|(?<=[。！？])/u', $block),
            2 => preg_split('/(?<=\s)/u', $block),
            default => mb_str_split($block, max(1, intdiv($size, 2))),
        } ?: [$block];
        $held = '';
        $sum = 0;
        foreach ($pieces as $piece) {
            $more = self::tokens($piece);
            // Many small pieces go together as far as they fit, except for lines, which may be rows
            if ($way > 0 && $sum + $more <= $size / 4) {
                $held .= $piece;
                $sum += $more;

                continue;
            }
            if ($held !== '') {
                $parts[] = [$at, $at + strlen($held), $sum, 0];
                $at += strlen($held);
            }
            [$held, $sum] = ['', 0];
            if ($more > $size && $way < 3) {
                self::split($parts, $piece, $at, $size, $way + 1);
                $at += strlen($piece);
            } elseif (trim($piece) === '') {
                $at += strlen($piece);
            } elseif ($way === 0 || $more > $size / 4) {
                $parts[] = [$at, $at + strlen($piece), $more, 0];
                $at += strlen($piece);
            } else {
                [$held, $sum] = [$piece, $more];
            }
        }
        if ($held !== '') {
            $parts[] = [$at, $at + strlen($held), $sum, 0];
        }
    }

    /** @param list<string> $pages @return list<array{0:int,1:int}> where each page begins and ends in the document they were joined to */
    public static function pages(array $pages, int $between): array
    {
        $at = 0;
        $places = [];
        foreach ($pages as $page) {
            $long = mb_strlen($page);
            $places[] = [$at, $at + $long];
            $at += $long + $between;
        }

        return $places;
    }

    /** @return list<int> the pages, from 1 on, that a piece stands on */
    public static function on(array $places, int $start, int $end): array
    {
        $found = [];
        foreach ($places as $at => [$from, $to]) {
            $from < $end && $to > $start && $found[] = $at + 1;
        }

        return $found;
    }
}
