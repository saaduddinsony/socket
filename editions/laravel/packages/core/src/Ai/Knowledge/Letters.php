<?php

namespace Socket\Core\Ai\Knowledge;

/** What the codes in a PDF's texts stand for */
final class Letters
{
    /** Names of letters that are not simply the letter, an accent on it, or a number */
    private const NAMES = 'space= exclam=! quotedbl=" numbersign=# dollar=$ percent=% ampersand=& quotesingle=\' parenleft=( parenright=) asterisk=* plus=+ comma=, hyphen=- period=. slash=/ '
        .'zero=0 one=1 two=2 three=3 four=4 five=5 six=6 seven=7 eight=8 nine=9 colon=: semicolon=; less=< equal== greater=> question=? at=@ bracketleft=[ backslash=\\ bracketright=] asciicircum=^ underscore=_ grave=` '
        .'braceleft={ bar=| braceright=} asciitilde=~ exclamdown=¡ cent=¢ sterling=£ currency=¤ yen=¥ brokenbar=¦ section=§ dieresis=¨ copyright=© ordfeminine=ª guillemotleft=« logicalnot=¬ registered=® macron=¯ '
        .'degree=° plusminus=± twosuperior=² threesuperior=³ acute=´ mu=µ paragraph=¶ periodcentered=· cedilla=¸ onesuperior=¹ ordmasculine=º guillemotright=» onequarter=¼ onehalf=½ threequarters=¾ questiondown=¿ '
        .'AE=Æ ae=æ OE=Œ oe=œ Eth=Ð eth=ð Thorn=Þ thorn=þ germandbls=ß multiply=× divide=÷ Oslash=Ø oslash=ø Lslash=Ł lslash=ł dotlessi=ı '
        .'quoteleft=‘ quoteright=’ quotesinglbase=‚ quotedblleft=“ quotedblright=” quotedblbase=„ guilsinglleft=‹ guilsinglright=› endash=– emdash=— bullet=• ellipsis=… dagger=† daggerdbl=‡ perthousand=‰ Euro=€ trademark=™ '
        .'fraction=⁄ minus=− florin=ƒ circumflex=ˆ tilde=˜ breve=˘ dotaccent=˙ ring=˚ hungarumlaut=˝ ogonek=˛ caron=ˇ fi=fi fl=fl ff=ff ffi=ffi ffl=ffl infinity=∞ partialdiff=∂ summation=∑ product=∏ pi=π integral=∫ '
        .'Omega=Ω radical=√ approxequal=≈ Delta=Δ lozenge=◊ notequal=≠ lessequal=≤ greaterequal=≥ arrowleft=← arrowup=↑ arrowright=→ arrowdown=↓ nbspace= sfthyphen=';

    private const ACCENTS = ['grave' => "\u{300}", 'acute' => "\u{301}", 'circumflex' => "\u{302}", 'tilde' => "\u{303}", 'dieresis' => "\u{308}", 'ring' => "\u{30A}", 'cedilla' => "\u{327}", 'caron' => "\u{30C}", 'macron' => "\u{304}", 'breve' => "\u{306}", 'ogonek' => "\u{328}", 'dotaccent' => "\u{307}", 'hungarumlaut' => "\u{30B}"];

    /** The letters of Mac's own table above 127 */
    private const MAC = 'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»… ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ';

    private static ?array $names = null;

    /** @return ?string the letter of a name such as "eacute", "uni00E9" or "g17", if it says one */
    public static function named(string $name): ?string
    {
        if (self::$names === null) {
            foreach (explode(' ', self::NAMES) as $one) {
                $at = strpos($one, '=', 1);
                self::$names[substr($one, 0, $at)] = substr($one, $at + 1);
            }
            self::$names['space'] = self::$names['nbspace'] = ' ';
        }
        if (isset(self::$names[$name])) {
            return self::$names[$name];
        }
        if (strlen($name) === 1) {
            return ctype_alpha($name) ? $name : null;
        }
        if (preg_match('/^uni((?:[0-9A-F]{4})+)$/', $name, $m)) {
            return (string) @mb_convert_encoding((string) hex2bin($m[1]), 'UTF-8', 'UTF-16BE');
        }
        if (preg_match('/^u([0-9A-F]{4,6})$/', $name, $m)) {
            return mb_chr((int) hexdec($m[1]), 'UTF-8') ?: null;
        }
        if (preg_match('/^([A-Za-z])([a-z]+)$/', $name, $m) && isset(self::ACCENTS[$m[2]])) {
            return self::whole($m[1].self::ACCENTS[$m[2]]);
        }
        $at = strpos($name, '.', 1);

        // "a.sc" is a small capital a, "f_i" two letters in one
        return $at !== false ? self::named(substr($name, 0, $at)) : (str_contains($name, '_') ? implode('', array_map(self::named(...), explode('_', $name))) : null);
    }

    /** A text outside of the page's drawing, which is Unicode when it says so */
    public static function text(string $bytes): string
    {
        return match (true) {
            str_starts_with($bytes, "\xFE\xFF") => (string) @mb_convert_encoding(substr($bytes, 2), 'UTF-8', 'UTF-16BE'),
            str_starts_with($bytes, "\xEF\xBB\xBF") => mb_scrub(substr($bytes, 3)),
            default => (string) @mb_convert_encoding($bytes, 'UTF-8', 'Windows-1252'),
        };
    }

    /** A letter and its accent as one, where there is such a letter */
    private static function whole(string $text): string
    {
        if (class_exists(\Normalizer::class)) {
            return \Normalizer::normalize($text, \Normalizer::FORM_C) ?: $text;
        }
        static $known;
        if ($known === null) {
            foreach (['grave' => 'ÀÈÌÒÙàèìòù:AEIOUaeiou', 'acute' => 'ÁÉÍÓÚÝáéíóúýĆćŃńŚśŹź:AEIOUYaeiouyCcNnSsZz', 'circumflex' => 'ÂÊÎÔÛâêîôû:AEIOUaeiou', 'tilde' => 'ÃÑÕãñõ:ANOano', 'dieresis' => 'ÄËÏÖÜŸäëïöüÿ:AEIOUYaeiouy', 'ring' => 'ÅåŮů:AaUu', 'cedilla' => 'ÇçŞş:CcSs', 'caron' => 'ČčĎďĚěŇňŘřŠšŤťŽž:CcDdEeNnRrSsTtZz', 'macron' => 'ĀāĒēĪīŌōŪū:AaEeIiOoUu', 'breve' => 'ĂăĞğ:AaGg', 'ogonek' => 'ĄąĘę:AaEe', 'dotaccent' => 'İŻż:IZz', 'hungarumlaut' => 'ŐőŰű:OoUu'] as $accent => $list) {
                [$ones, $plain] = explode(':', $list);
                foreach (mb_str_split($ones) as $at => $one) {
                    $known[$plain[$at].self::ACCENTS[$accent]] = $one;
                }
            }
        }

        return $known[$text] ?? $text;
    }

    /** @return array<int,string> the letters of a font with one byte to a letter */
    public static function ones(string $encoding, string $font): array
    {
        static $made = [];
        // A font of signs has its own order, which only its own table tells
        $signs = $encoding === '' && preg_match('/Symbol|Dingbats/i', $font) === 1;
        $key = $signs ? 'signs' : ($encoding === 'MacRomanEncoding' ? 'mac' : ($encoding === '' ? 'standard' : 'win'));
        if (isset($made[$key])) {
            return $made[$key];
        }
        $letters = [];
        for ($code = 32; $code < 127; $code++) {
            $letters[$code] = chr($code);
        }
        if ($key === 'signs') {
            $letters[0xB7] = $letters[0x6C] = $letters[0x6E] = '•';
        } elseif ($key === 'mac') {
            foreach (mb_str_split(self::MAC) as $at => $letter) {
                $letters[128 + $at] = ['ﬁ' => 'fi', 'ﬂ' => 'fl'][$letter] ?? $letter;
            }
        } else {
            for ($code = 128; $code < 256; $code++) {
                $letters[$code] = (string) @mb_convert_encoding(chr($code), 'UTF-8', 'Windows-1252');
            }
            foreach ([127, 129, 141, 143, 144, 157] as $code) {
                $letters[$code] = '•';
            }
            if ($key === 'standard') {
                foreach ([39 => '’', 96 => '‘', 169 => "'", 170 => '“', 172 => '‹', 173 => '›', 174 => 'fi', 175 => 'fl', 177 => '–', 178 => '†', 179 => '‡', 180 => '·', 183 => '•', 184 => '‚', 185 => '„', 186 => '”', 188 => '…', 208 => '—', 225 => 'Æ', 227 => 'ª', 232 => 'Ł', 233 => 'Ø', 234 => 'Œ', 235 => 'º', 241 => 'æ', 245 => 'ı', 248 => 'ł', 249 => 'ø', 250 => 'œ', 251 => 'ß'] as $code => $letter) {
                    // Most files without a word on this mean Windows' order after all, except for the marks of old
                    ($code < 192 || $code === 208) && $letters[$code] = $letter;
                }
            }
        }

        return $made[$key] = $letters;
    }

    /**
     * Reads the table that says what a font's codes mean.
     *
     * @return array{map?:array<int,string>,step?:int,short?:array<int,true>}
     */
    public static function map(string $table): array
    {
        $map = $short = [];
        $longest = 0;
        if (preg_match_all('/begincodespacerange(.*?)endcodespacerange/s', $table, $found)) {
            foreach ($found[1] as $part) {
                preg_match_all('/<\s*([0-9A-Fa-f\s]+)>\s*<\s*([0-9A-Fa-f\s]+)>/', $part, $pairs, PREG_SET_ORDER);
                foreach ($pairs as [, $from, $to]) {
                    $long = intdiv(strlen(preg_replace('/\s/', '', $from)) + 1, 2);
                    $longest = max($longest, $long);
                    if ($long === 1) {
                        for ($code = (int) hexdec(trim($from)), $last = min(255, (int) hexdec(trim($to))); $code <= $last; $code++) {
                            $short[$code] = true;
                        }
                    }
                }
            }
        }
        $text = function (string $hex): string {
            $hex = preg_replace('/\s/', '', $hex);
            $hex = strlen($hex) <= 2 ? str_pad($hex, 4, '0', STR_PAD_LEFT) : str_pad($hex, (int) (ceil(strlen($hex) / 4) * 4), '0', STR_PAD_LEFT);

            return (string) @mb_convert_encoding((string) hex2bin($hex), 'UTF-8', 'UTF-16BE');
        };
        if (preg_match_all('/beginbfchar(.*?)endbfchar/s', $table, $found)) {
            foreach ($found[1] as $part) {
                preg_match_all('/<\s*([0-9A-Fa-f\s]+)>\s*<\s*([0-9A-Fa-f\s]*)>/', $part, $pairs, PREG_SET_ORDER);
                foreach ($pairs as [, $code, $to]) {
                    $map[(int) hexdec(preg_replace('/\s/', '', $code))] = $text($to);
                }
            }
        }
        if (preg_match_all('/beginbfrange(.*?)endbfrange/s', $table, $found)) {
            foreach ($found[1] as $part) {
                preg_match_all('/<\s*([0-9A-Fa-f\s]+)>\s*<\s*([0-9A-Fa-f\s]+)>\s*(?:<\s*([0-9A-Fa-f\s]*)>|\[([^\]]*)\])/', $part, $ranges, PREG_SET_ORDER);
                foreach ($ranges as $one) {
                    $first = (int) hexdec(preg_replace('/\s/', '', $one[1]));
                    $last = min((int) hexdec(preg_replace('/\s/', '', $one[2])), $first + 65_535);
                    if (isset($one[4])) {
                        preg_match_all('/<\s*([0-9A-Fa-f\s]*)>/', $one[4], $list);
                        foreach ($list[1] as $at => $to) {
                            $first + $at <= $last && $map[$first + $at] = $text($to);
                        }

                        continue;
                    }
                    $start = $text($one[3]);
                    $front = mb_substr($start, 0, -1);
                    $end = $start === '' ? 0 : mb_ord(mb_substr($start, -1), 'UTF-8');
                    for ($code = $first; $code <= $last; $code++) {
                        $map[$code] = $front.(string) mb_chr($end + $code - $first, 'UTF-8');
                    }
                }
            }
        }
        $map = array_map(fn ($one) => strtr($one, ["\u{FB00}" => 'ff', "\u{FB01}" => 'fi', "\u{FB02}" => 'fl', "\u{FB03}" => 'ffi', "\u{FB04}" => 'ffl', "\u{A0}" => ' ']), $map);

        return $map === [] ? [] : ['map' => $map] + ($longest === 0 ? [] : ['step' => $longest]) + ($longest > 1 && $short !== [] ? ['short' => $short] : []);
    }
}
