<?php

namespace Socket\Core\Ai\Knowledge;

/** Finds texts by their words, the same way on every database: the database brings those that have some, and here they are weighed */
final class Words
{
    private const EMPTY = ' a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its me my no not of on or our she so some such than that the their them then there these they this those to us was we were what when where which who why will with would you your about please tell give show find '
        .'der die das und ist ein eine einer von mit für auf den dem des im zu nicht wie was wer wo le la les et est un une de des du en pour avec dans sur que qui quoi comment el los las y es una por con para como qué cuál o do da os as é em um uma não com ';

    /** Scripts that put no space between their words */
    private const DENSE = '\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}';

    /** @return list<string> the words that say what is looked for, cut back to what their forms share */
    public static function asked(string $question, string $language = 'english'): array
    {
        $question = mb_strtolower(mb_substr($question, 0, 2_000));
        preg_match_all('/['.self::DENSE.']+|(?:(?!['.self::DENSE.'])[\pL\pM\pN])+/u', $question, $found);
        $words = $all = [];
        foreach ($found[0] as $word) {
            if (preg_match('/['.self::DENSE.']/u', $word)) {
                $letters = mb_str_split($word);
                for ($at = 0; $at < max(1, count($letters) - 1); $at++) {
                    $words[implode('', array_slice($letters, $at, 2))] = true;
                }

                continue;
            }
            $all[$word] = true;
            str_contains(self::EMPTY, " {$word} ") || (mb_strlen($word) < 2 && ! is_numeric($word)) || $words[self::root($word, $language)] = true;
        }

        // Nothing but small words is still a question
        return array_slice(array_map(strval(...), array_keys($words ?: $all)), 0, 40);
    }

    private static function root(string $word, string $language): string
    {
        $long = mb_strlen($word);
        if ($long < 5 || preg_match('/\d/', $word)) {
            return $word;
        }
        if ($language === 'english') {
            foreach (['/ies$/' => '', '/(?:ing|edly|ed|er|ers|es|ly)$/' => '', '/(?<!s)s$/' => '', '/(?:tion|tions|ment|ments|ness)$/' => '', '/[ey]$/' => ''] as $end => $with) {
                $cut = (string) preg_replace($end, $with, $word);
                if ($cut !== $word && strlen($cut) >= 4) {
                    return (string) preg_replace('/([b-df-hj-np-tv-z])\1$/', '$1', $cut);
                }
            }

            return $word;
        }

        // Of a language it does not know, only that words change at their ends
        return mb_substr($word, 0, $long > 7 ? $long - 2 : $long - 1);
    }

    /**
     * @param  list<string>  $words  as asked() gives them
     * @param  array<string,string>  $texts  by their id
     * @param  int  $all  how many texts there are, the ones without any of the words included
     * @return array<string,float> how well each fits, the best first
     */
    public static function weigh(array $words, array $texts, int $all): array
    {
        if ($words === [] || $texts === []) {
            return [];
        }
        $counts = $long = [];
        $has = array_fill(0, count($words), 0);
        foreach ($texts as $id => $text) {
            $text = mb_strtolower($text);
            $long[$id] = max(1, str_word_count($text) ?: intdiv(mb_strlen($text), 3));
            foreach ($words as $at => $word) {
                $quoted = preg_quote($word, '/');
                $many = (int) preg_match_all(preg_match('/['.self::DENSE.']/u', $word) ? "/{$quoted}/u" : "/(?<![\\pL\\pN]){$quoted}\\pL{0,6}(?![\\pL\\pN])/u", $text);
                $counts[$id][$at] = $many;
                $many > 0 && $has[$at]++;
            }
        }
        $usual = array_sum($long) / count($long);
        $scores = [];
        foreach ($counts as $id => $list) {
            $score = 0.0;
            foreach ($list as $at => $many) {
                if ($many > 0) {
                    $rare = log(1 + (max($all, count($texts)) - $has[$at] + 0.5) / ($has[$at] + 0.5));
                    $score += $rare * $many * 2.2 / ($many + 1.2 * (0.25 + 0.75 * $long[$id] / $usual));
                }
            }
            $score > 0 && $scores[$id] = $score;
        }
        arsort($scores);

        return $scores;
    }

    /** Whether the database's own list of words cannot find this one */
    public static function dense(string $word): bool
    {
        return preg_match('/['.self::DENSE.']/u', $word) === 1;
    }
}
