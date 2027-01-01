<?php

namespace Socket\Core\Ai\Knowledge;

/** A document as its sections, one in another, the way its table of contents would show them */
final class Tree
{
    /** More sections than this help nobody to find one. The smallest go into those above them. */
    private const MOST = 5000;

    /** @return list<array{0:int,1:int,2:string,3:int}> where a heading stands: its first byte, its level, its words and its line */
    public static function headings(string $text): array
    {
        $found = [];
        $code = false;
        foreach (self::lines($text) as $line => [$at, $words]) {
            if (preg_match('/^\s{0,3}(```|~~~)/', $words)) {
                $code = ! $code;
            } elseif (! $code && preg_match('/^(\#{1,6})[ \t]+(.*?)[ \t#]*$/D', rtrim($words), $m) && $m[2] !== '') {
                $found[] = [$at, strlen($m[1]), self::title($m[2]), $line];
            }
        }

        return $found;
    }

    /** @return array<int,array{0:int,1:string}> by its number, counted from 1: where a line begins, and what it says */
    public static function lines(string $text): array
    {
        $lines = [];
        $at = 0;
        foreach (explode("\n", $text) as $number => $line) {
            $lines[$number + 1] = [$at, $line];
            $at += strlen($line) + 1;
        }

        return $lines;
    }

    public static function title(string $words): string
    {
        $words = trim(preg_replace(['/!?\[([^\]]*)\]\([^)]*\)/', '/[*_`]{1,3}(\S[^*_`]*)[*_`]{1,3}/u', '/\s+/u'], ['$1', '$1', ' '], $words) ?? $words);

        return mb_strlen($words) > 200 ? mb_substr($words, 0, 199).'…' : $words;
    }

    /**
     * @param  list<array{0:int,1:int,2:string,3:int}>  $sections  in the order of the text
     * @param  list<array{0:int,1:int}>  $pages  where each page begins and ends, in letters
     * @return list<array> what stands in each section itself, without the sections in it
     */
    public static function build(string $text, array $sections, array $pages, int $most): array
    {
        while (count($sections) > self::MOST && ($deepest = max(array_column($sections, 1))) > min(array_column($sections, 1))) {
            $sections = array_values(array_filter($sections, fn ($one) => $one[1] < $deepest));
        }
        count($sections) > self::MOST && $sections = [];
        $first = $sections[0][0] ?? strlen($text);
        if (trim(substr($text, 0, $first)) !== '') {
            array_unshift($sections, [0, $sections === [] ? 1 : min(array_column($sections, 1)), $sections === [] ? '' : 'Introduction', 1]);
        }
        $rows = $path = [];
        $letters = 0;
        $counted = 0;
        $add = function (string $title, int $line, string $piece, int $start) use (&$rows, &$path, $pages): string {
            $id = sprintf('%04d', count($rows) + 1);
            $above = end($path) ?: null;
            $end = $start + mb_strlen($piece);
            $on = $pages === [] ? [] : Chunks::on($pages, $start, max($start, $end));
            $rows[] = [
                'node_id' => $id, 'title' => $title, 'depth' => count($path), 'parent_node_id' => $above[0] ?? null, 'text' => $piece, 'line_num' => $line, 'tokens' => Chunks::tokens($piece),
                'meta' => ['headers' => [...array_column($path, 1), $title], 'start_char' => $start, 'end_char' => $end] + ($on === [] ? [] : ['pages' => $on, 'start_page' => $on[0], 'end_page' => $on[count($on) - 1]]),
            ];

            return $id;
        };
        foreach ($sections as $at => [$begin, $level, $title, $line]) {
            $piece = substr($text, $begin, ($sections[$at + 1][0] ?? strlen($text)) - $begin);
            $letters += mb_strlen(substr($text, $counted, $begin - $counted));
            $counted = $begin;
            $start = $letters + mb_strlen($piece) - mb_strlen(ltrim($piece));
            $piece = trim($piece);
            $path = array_filter($path, fn ($above) => $above < $level, ARRAY_FILTER_USE_KEY);
            $title = $title !== '' ? $title : self::first($piece);
            if (Chunks::tokens($piece) <= $most) {
                $path[$level] = [$add($title, $line, $piece, $start), $title];

                continue;
            }
            // Too long for one: it stays as the heading, and what it says goes into parts below it
            $parts = Chunks::cut($piece, $most, 0);
            $path[$level] = [$add($title, $line, self::first($piece), $start), $title];
            foreach ($parts as $number => $part) {
                $words = self::first(preg_replace('/^\s*\#{1,6}[^\n]*\n+/', '', $part['text']) ?? $part['text']);
                $add('Part '.($number + 1).' of '.count($parts).($words === '' ? '' : ": {$words}"), $line + substr_count(mb_substr($piece, 0, $part['start']), "\n"), $part['text'], $start + $part['start']);
            }
        }

        return $rows;
    }

    /** What a text begins with, short enough for a title */
    private static function first(string $text): string
    {
        $line = self::title(ltrim(strtok(ltrim($text), "\n") ?: '', "# \t|-"));

        return mb_strlen($line) > 80 ? rtrim(mb_substr($line, 0, 79)).'…' : $line;
    }

    /** @param list<array> $rows @return list<array{title:string,node_id:string,nodes?:list<array>}> one in another, for the pages of the dashboard */
    public static function structure(array $rows): array
    {
        $under = [];
        foreach ($rows as $row) {
            $under[$row['parent_node_id'] ?? ''][] = $row;
        }
        $of = function (string $above) use (&$of, $under): array {
            return array_map(function ($row) use ($of) {
                $nodes = $of($row['node_id']);

                return ['title' => $row['title'], 'node_id' => $row['node_id']] + ($nodes === [] ? [] : ['nodes' => $nodes]);
            }, $under[$above] ?? []);
        };

        return $of('');
    }

    /** @param list<array> $rows each with its node_id, title and depth @return string one line for each section */
    public static function outline(array $rows, string $before = '', int $words = 0): string
    {
        return implode("\n", array_map(function ($row) use ($before, $words) {
            $about = $words === 0 ? '' : self::about($row, $words);

            return str_repeat('  ', (int) $row['depth'])."[{$before}{$row['node_id']}] {$row['title']}".($about === '' ? '' : ": {$about}");
        }, $rows));
    }

    /** In short, what a section is about: what a model wrote of it, or else how it begins */
    private static function about(array $row, int $words): string
    {
        $text = $row['summary'] ?? preg_replace('/^\s*\#{1,6}[^\n]*(\n|$)/', '', (string) $row['text']);
        $text = trim(preg_replace('/\s+/u', ' ', (string) $text) ?? '');

        return mb_strlen($text) > $words ? mb_substr($text, 0, $words).'…' : $text;
    }
}
