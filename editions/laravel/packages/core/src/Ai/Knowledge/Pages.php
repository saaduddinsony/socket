<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Data\Own;
use Socket\Core\Project;

/**
 * Finds the page of a document that a citation points at. A piece over several pages is compared with each of them,
 * and only a clear winner counts: a page number that is wrong is worse than a range that is right.
 */
final class Pages
{
    /** A piece over more pages keeps its range, since one sentence cannot tell so many apart */
    private const MOST = 12;

    private const HEAD = 60;

    public function __construct(private Project $project) {}

    /**
     * @param  array<int,array>  $cited  by their numbers
     * @param  array<int,string>  $texts  the whole text behind each
     * @return array<int,array> with page, pages, page_exact, page_mentions and page_excerpts
     */
    public function of(string $answer, array $cited, array $texts): array
    {
        $on = [];
        foreach ($cited as $key => $unit) {
            $pages = array_values(array_filter((array) ($unit['meta']['pages'] ?? []), fn ($page) => is_int($page) && $page > 0));
            $pages !== [] && $unit['kind'] === 'kb_chunk' && is_string($unit['source_id'] ?? null) && $on[$key] = $pages;
        }
        if ($on === []) {
            return $cited;
        }
        $sources = array_column((new Own($this->project))->all('ai.sources', ['id' => array_values(array_unique(array_map(fn ($key) => $cited[$key]['source_id'], array_keys($on))))]), null, 'id');
        $shelf = new Shelf($this->project);
        $whole = [];
        $said = self::claims($answer);
        foreach ($on as $key => $pages) {
            $source = $sources[$cited[$key]['source_id']] ?? null;
            if ($source === null) {
                continue;
            }
            $claims = $said[$key] ?? [];
            $excerpts = [];
            if (count($pages) === 1) {
                $mentions = array_fill(0, count($claims), $pages[0]);
            } else {
                $here = [];
                if (count($pages) <= self::MOST) {
                    $made = json_decode($source['derivatives'] ?: '{}', true) ?: [];
                    $places = array_column($made['page_text'] ?? [], null, 'page');
                    $text = $whole[$source['id']] ??= (string) $shelf->read($made['markdown'][0]['storage_path'] ?? '');
                    foreach ($pages as $page) {
                        isset($places[$page]) && $text !== '' && $here[$page] = mb_substr($text, $places[$page]['start'], $places[$page]['end'] - $places[$page]['start']);
                    }
                }
                // A page that could not be read might be the right one
                $words = count($here) === count($pages) ? self::shared($texts[$key] ?? '', $here) : [];
                $mentions = array_map(fn ($claim) => self::best($claim, $words), $claims);
                foreach ($mentions as $at => $page) {
                    $page !== null && $excerpts[$page] ??= self::nearest($claims[$at], $here[$page]);
                }
            }
            $exact = $mentions !== [] && ! in_array(null, $mentions, true);
            $used = array_values(array_unique($exact ? $mentions : $pages));
            sort($used);
            $about = ['page' => count($pages) === 1 ? $pages[0] : (array_values(array_filter($mentions))[0] ?? null), 'pages' => $used, 'page_exact' => $exact || count($pages) === 1, 'page_mentions' => $mentions] + ($excerpts === [] ? [] : ['page_excerpts' => (object) $excerpts]);
            $cited[$key] = ['meta' => $cited[$key]['meta'] + ['citation_pages' => $about]] + $cited[$key] + $about;
        }

        return $cited;
    }

    /** @return array<int,list<string>> for each number, the statement in front of each of its marks */
    private static function claims(string $answer): array
    {
        $found = [];
        preg_match_all('/(?:\s*\[\d+\])+/', $answer, $groups, PREG_OFFSET_CAPTURE);
        foreach ($groups[0] as [$marks, $at]) {
            $parts = array_values(array_filter(preg_split('/(?<=[.!?])\s+|(?<=[。！？।॥])|\n+/u', mb_strcut($answer, max(0, $at - 4000), min($at, 4000))) ?: [], fn ($part) => trim($part) !== ''));
            $claim = (string) preg_replace('/\[\d+\]/', ' ', array_pop($parts) ?? '');
            // "Yes [1]." says little alone, so what led to it counts too
            while ($parts !== [] && count(self::words($claim)) < 4) {
                $claim = preg_replace('/\[\d+\]/', ' ', array_pop($parts)).' '.$claim;
            }
            preg_match_all('/\d+/', $marks, $keys);
            foreach ($keys[0] as $key) {
                $found[(int) $key][] = $claim;
            }
        }

        return $found;
    }

    /** @return array<string,true> */
    private static function words(string $text): array
    {
        $words = [];
        foreach (preg_split('/[\p{P}\p{S}\p{Z}\p{C}]+/u', mb_strtolower($text), -1, PREG_SPLIT_NO_EMPTY) ?: [] as $word) {
            // Where words are not parted by spaces, two signs that follow each other stand for one
            foreach (preg_split('/([\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}]+)/u', $word, -1, PREG_SPLIT_DELIM_CAPTURE | PREG_SPLIT_NO_EMPTY) ?: [] as $part) {
                if (preg_match('/^[\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}]/u', $part)) {
                    $signs = mb_str_split($part);
                    foreach (array_keys($signs) as $at) {
                        ($at === 0 || isset($signs[$at + 1])) && $words[$signs[$at].($signs[$at + 1] ?? '')] = true;
                    }
                } else {
                    $words[$part] = true;
                }
            }
        }

        return $words;
    }

    private static function squashed(string $text): string
    {
        return (string) preg_replace('/[^\pL\pM\pN]+/u', '', mb_strtolower($text));
    }

    /**
     * The words of each page that stand in the piece, since the model saw only those
     *
     * @param  array<int,string>  $pages
     * @return array<int,array<string,true>>
     */
    private static function shared(string $piece, array $pages): array
    {
        if ($piece === '') {
            return array_map(fn ($text) => self::words($text), $pages);
        }
        ksort($pages);
        $all = self::squashed($piece);
        $inside = self::words($piece);
        $numbers = array_keys($pages);
        $starts = [$numbers[0] => 0];
        $from = 0;
        foreach (array_slice($numbers, 1) as $page) {
            $head = mb_substr(self::squashed($pages[$page]), 0, self::HEAD);
            $at = strlen($head) >= 12 ? strpos($all, $head, min(strlen($all), $from + 1)) : false;
            if ($at === false && $page === end($numbers)) {
                // The piece ends within the first lines of its last page
                for ($long = mb_strlen($head) - 1; $long >= 12; $long--) {
                    if (str_ends_with($all, $some = mb_substr($head, 0, $long))) {
                        $at = strlen($all) - strlen($some);
                        break;
                    }
                }
            }
            $at !== false && $starts[$page] = $from = $at;
        }
        $found = [];
        foreach ($numbers as $place => $page) {
            $words = array_intersect_key(self::words($pages[$page]), $inside);
            $next = $numbers[$place + 1] ?? null;
            if (isset($starts[$page]) && ($next === null || isset($starts[$next]))) {
                $part = substr($all, $starts[$page], ($next === null ? strlen($all) : $starts[$next]) - $starts[$page]);
                $words = array_filter($words, fn ($word) => str_contains($part, self::squashed((string) $word)), ARRAY_FILTER_USE_KEY);
            }
            $found[$page] = $words;
        }

        return $found;
    }

    /** @param array<int,array<string,true>> $pages the words of each */
    private static function best(string $claim, array $pages): ?int
    {
        $wanted = self::words($claim);
        if ($wanted === [] || $pages === []) {
            return null;
        }
        $weights = [];
        foreach (array_keys($wanted) as $word) {
            $on = count(array_filter($pages, fn ($words) => isset($words[$word])));
            // A word that is on every page tells nothing. Numbers are what people check.
            $on > 0 && $weights[$word] = log(count($pages) / $on) * (preg_match('/\d/', (string) $word) ? 2 : 1);
        }
        $scores = array_map(fn ($words) => array_sum(array_intersect_key($weights, $words)), $pages);
        arsort($scores);
        [$first, $second] = [...array_values($scores), 0, 0];
        if ($first <= 0 || $first - $second < 0.25 * $first) {
            return null;
        }
        $page = array_key_first($scores);
        $proof = array_filter(array_keys(array_intersect_key($weights, $pages[$page])), fn ($word) => $weights[$word] > 0 && (strlen((string) $word) >= 4 || preg_match('/\d/', (string) $word)));

        return count($proof) >= 2 || preg_grep('/\d/', array_map(strval(...), $proof)) !== [] ? $page : null;
    }

    /** The sentence of a page that is closest to a statement */
    private static function nearest(string $claim, string $page): string
    {
        $wanted = self::words($claim);
        $best = '';
        $most = -1;
        foreach (preg_split('/(?<=[.!?])\s+|(?<=[。！？।॥])|\n+/u', $page) ?: [] as $sentence) {
            $sentence = trim((string) preg_replace('/\s+/u', ' ', $sentence));
            $same = count(array_intersect_key(self::words($sentence), $wanted));
            if ($sentence !== '' && $same > $most) {
                [$best, $most] = [$sentence, $same];
            }
        }

        return mb_strlen($best) <= 240 ? $best : rtrim(mb_substr($best, 0, 239)).'…';
    }
}
