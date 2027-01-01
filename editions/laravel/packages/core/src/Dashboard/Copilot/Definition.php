<?php

namespace Socket\Core\Dashboard\Copilot;

/**
 * Takes the values out of a definition before a model reads it: out of a default, a rule, a policy, a view or a function.
 * It reads the SQL piece by piece and knows where every kind of text begins and ends, in Postgres' writing and in MySQL's.
 * Where it can't tell, it takes out more: from there to the end.
 */
final class Definition
{
    private const HIDDEN = '[hidden]';

    /** Functions that take a key or a password, or send one along */
    private const KEYED = '/crypt|hmac|dblink|^pgp_|^(sign|verify|digest)$|http_(get|post|put|patch|delete|request|collect)|^set_config$/i';

    private const CUT = '…';

    /** Somebody's own definition could keep the server busy for seconds. A longer one, or a text in a text in a text, is hidden as a whole. */
    private const LONGEST = 262_144;

    private const DEEPEST = 12;

    /** What may follow the name of a column that holds a password, and is no password */
    private const GRAMMAR = ['text', 'varchar', 'character', 'varying', 'char', 'citext', 'bytea', 'uuid', 'json', 'jsonb', 'not', 'null', 'is', 'in', 'like', 'ilike', 'and', 'or', 'from', 'as', 'asc', 'desc', 'on', 'to', 'by', 'default', 'primary', 'unique', 'references', 'type', 'cascade', 'restrict', 'set', 'drop', 'add', 'using', 'with', 'where', 'then', 'end', 'else', 'when', 'valid', 'collate', 'check', 'generated', 'constraint', 'returning', 'order', 'group', 'limit', 'union', 'into', 'values', 'select', 'join', 'left', 'inner', 'for', 'rename', 'column', 'current_timestamp', 'now', 'gen_random_uuid', 'gen_random_bytes', 'between', 'distinct', 'nulls', 'policy', 'table', 'enable', 'disable', 'owner', 'if', 'exists'];

    private const SPACE = 'space', COMMENT = 'comment', TEXT = 'text', NAME = 'name', QUOTED = 'quoted', NUMBER = 'number', OTHER = 'other', LOST = 'lost';

    /** @var list<array{0:string,1:string,2:string,3?:string}> kind, as it was written, what it says, and the tag of a text in dollars */
    private array $pieces = [];

    /**
     * @param  list<string|int>  $kept  columns that are kept from the model
     * @param  ?array<string,true>  $known  names in the database, in lower case. Anything else in double quotes may be a text of MySQL's.
     */
    private function __construct(private string $sql, private array $kept, private ?array $known, private int $depth = 0)
    {
        $this->cut();
    }

    /** @param bool $own it is about a secret whatever it says, as the default of a kept column is */
    public static function plain(string $sql, array $kept, ?array $known, bool $own): string
    {
        if (strlen($sql) > self::LONGEST) {
            return self::HIDDEN;
        }
        $kept = array_map(fn ($name) => mb_strtolower((string) $name), $kept);

        return (new self(mb_scrub($sql), $kept, $known))->hide($own);
    }

    /**
     * SQL for a record that others read: what was done to which table stays, and every value is out, secret or not. Nobody
     * has to guess then. Written once, it says the same when it goes through here again.
     *
     * @param bool $wrong it did not work, so a name in double quotes may be a value in the wrong quotes
     */
    public static function bare(string $sql, int $most, bool $wrong = false): string
    {
        // Nothing after this comes near the end of what is kept
        $text = trim(preg_replace('/\s+/u', ' ', self::strip(mb_strcut(mb_scrub($sql), 0, 20_000), $wrong)) ?? self::CUT);

        return mb_strlen($text) > $most ? mb_substr($text, 0, $most - 1).self::CUT : $text;
    }

    private static function strip(string $sql, bool $wrong, int $depth = 0): string
    {
        if ($depth > self::DEEPEST) {
            return self::CUT;
        }
        $pieces = (new self($sql, [], null))->pieces;
        $out = $before = '';
        $near = $values = $glued = false;
        foreach ($pieces as $at => [$kind, $raw, $said]) {
            if ($kind === self::SPACE || $kind === self::COMMENT) {
                $out .= ' ';
                $glued = false;
                continue;
            }
            if ($kind === self::LOST || str_starts_with($raw, self::CUT)) {
                return $out.self::CUT;
            }
            $word = strtolower($said);
            if ($glued && ! in_array($raw, [';', ')', ','], true)) {
                continue; // the rest of a password that somebody typed without quotes
            }
            $glued = false;
            $keep = match ($kind) {
                self::NAME => self::isPlainWord($said) && (! $near || in_array($word, self::GRAMMAR, true)),
                self::QUOTED => ! $near && ! $values && ! $wrong && preg_match('/^[\w$]{1,63}$/Du', $said) === 1 && self::isPlainWord($said) && ! ($before === '=' && ($pieces[$at + 1][1] ?? '') !== '.'),
                self::OTHER => true,
                default => false,
            };
            if ($kind === self::TEXT && isset($pieces[$at][3]) && in_array($before, ['as', 'do', 'plpgsql', 'sql'], true) && preg_match('/\b(begin|select|insert|update|delete|return|call|perform|execute)\b/i', $said)) {
                $out .= '$$'.self::strip($said, $wrong, $depth + 1).'$$';
            } elseif ($keep) {
                $out .= $raw;
            } else {
                $out .= '?';
                $glued = $kind === self::NAME && $near;
            }
            if ($kind === self::NAME && $word === 'stdin') {
                return $out.' '.self::CUT; // the rows follow
            }
            $values = match (true) {
                $kind === self::NAME && $word === 'values' => true,
                $raw === ';', $kind === self::NAME && in_array($word, ['select', 'returning', 'on', 'from', 'where'], true) => false,
                default => $values,
            };
            $near = match (true) {
                in_array($kind, [self::NAME, self::QUOTED], true) && self::isSecret($said), $word === 'by' && $before === 'identified' => true,
                $near => ($kind === self::NAME && in_array($word, ['to', 'is', 'by'], true)) || ($kind === self::OTHER && in_array($raw, ['=', ':', '>'], true)),
                default => false,
            };
            $before = $word;
        }

        return $out;
    }

    /** A name that somebody chose, and no key that stands there without quotes */
    private static function isPlainWord(string $name): bool
    {
        return mb_strlen($name) <= 63 && Safe::withoutKeys($name) === $name && (strlen($name) < 16 || preg_match_all('/(?<=[a-z])\d|(?<=\d)[a-z]/i', $name) < 4);
    }

    /** Whether SQL names one of these columns, or anything with the name of a secret when that is asked. Also when it can't be read to its end. */
    public static function names(string $sql, array $columns, bool $secrets = false): bool
    {
        $wanted = array_map(fn ($name) => mb_strtolower((string) $name), $columns);
        foreach (strlen($sql) > self::LONGEST ? [[self::LOST, '', '']] : (new self(mb_scrub($sql), [], null))->pieces as [$kind, , $said]) {
            if ($kind === self::LOST || (in_array($kind, [self::NAME, self::QUOTED], true) && (in_array(mb_strtolower($said), $wanted, true) || ($secrets && self::isSecret($said))))) {
                return true;
            }
        }

        return false;
    }

    // ------------------------------------------------------------------ reading

    private function take(string $kind, int &$at, int $to, ?string $said = null, ?string $tag = null): void
    {
        $raw = substr($this->sql, $at, $to - $at);
        $this->pieces[] = $tag === null ? [$kind, $raw, $said ?? $raw] : [$kind, $raw, $said, $tag];
        $at = $to;
    }

    private function cut(): void
    {
        [$sql, $at, $end] = [$this->sql, 0, strlen($this->sql)];
        while ($at < $end) {
            $is = fn (string $pattern, ?array &$m = null) => preg_match("/\\G(?:{$pattern})/s", $sql, $m, 0, $at) === 1;
            if ($is('\s+', $m)) {
                $this->take(self::SPACE, $at, $at + strlen($m[0]));
            } elseif ($is('--[^\n]*', $m)) {
                $this->take(self::COMMENT, $at, $at + strlen($m[0]));
            } elseif ($is('\/\*')) {
                $to = $this->closed($at);
                $this->take($to === null ? self::LOST : self::COMMENT, $at, $to ?? $end);
            } elseif ($is('\$((?:[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?)\$', $m)) {
                $from = $at + strlen($m[0]);
                $to = strpos($sql, $m[0], $from);
                $to === false ? $this->take(self::LOST, $at, $end) : $this->take(self::TEXT, $at, $to + strlen($m[0]), substr($sql, $from, $to - $from), $m[0]);
            } elseif ($is('\$\d+', $m)) {
                $this->take(self::OTHER, $at, $at + strlen($m[0]));
            } elseif ($is("(?:[eE]|[uU]&|[nN]|[bB]|[xX])?'", $m)) {
                $this->text($at, $m[0]);
            } elseif ($is('(?:[uU]&)?"', $m) || $is('`', $m)) {
                $this->quoted($at, $m[0]);
            } elseif ($is('0[xX][0-9A-Fa-f_]+|0[bB][01_]+|0[oO][0-7_]+', $m)) {
                // What it says can't be seen without working it out
                $this->take(self::NUMBER, $at, $at + strlen($m[0]), '');
            } elseif ($is('(?:\d[\d_]*(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?', $m)) {
                $this->take(self::NUMBER, $at, $at + strlen($m[0]));
            } elseif ($is('[A-Za-z_\x80-\xff][A-Za-z0-9_$\x80-\xff]*', $m)) {
                $this->take(self::NAME, $at, $at + strlen($m[0]));
            } elseif ($is("#(?![>#-])[^\\n]*['\"`$]")) {
                // An operator of Postgres', or a comment of MySQL's with half a text in it
                $this->take(self::LOST, $at, $end);
            } else {
                $this->take(self::OTHER, $at, $at + (ord($sql[$at]) < 0x80 ? 1 : strlen(mb_strcut(substr($sql, $at, 4), 0, 4))));
            }
        }
    }

    /** Where a comment with others in it ends */
    private function closed(int $at): ?int
    {
        $depth = 0;
        while (preg_match('/\/\*|\*\//', $this->sql, $m, PREG_OFFSET_CAPTURE, $at)) {
            $at = $m[0][1] + 2;
            $depth += $m[0][0] === '/*' ? 1 : -1;
            if ($depth === 0) {
                return $at;
            }
        }

        return null;
    }

    /** '…', E'…', U&'…', N'…', b'…' and x'…' */
    private function text(int &$at, string $start): void
    {
        $from = $at + strlen($start);
        $kind = strtolower($start[0]);
        $body = $kind === 'e' ? "(?:[^'\\\\]++|\\\\.|'')*+" : "(?:[^']++|'')*+";
        if (preg_match("/\\G({$body})'/s", $this->sql, $m, 0, $from) !== 1 || ($kind !== 'e' && str_contains($m[1], '\\') && preg_match("/\\\\'|\\\\$/", $m[1]))) {
            // Not closed. Or a \ before a quote, which ends the text in Postgres and goes on in MySQL.
            $this->take(self::LOST, $at, strlen($this->sql));

            return;
        }
        $said = str_replace("''", "'", $m[1]);
        if ($kind === 'e') {
            $said = preg_replace('/\\\\([^0-7xuU])/', '$1', $said);
        }
        // Bytes and numbers of letters say something that can't be seen
        $blind = in_array($kind, ['b', 'x', 'u'], true) || ($kind === 'e' && preg_match('/\\\\[0-7xuU]/', $said));
        $this->take(self::TEXT, $at, $from + strlen($m[0]), $blind ? null : $said);
        $blind && $this->pieces[count($this->pieces) - 1][2] = "\0";
    }

    /** "…", U&"…" and `…` */
    private function quoted(int &$at, string $start): void
    {
        $quote = substr($start, -1);
        $from = $at + strlen($start);
        if (preg_match("/\\G((?:[^{$quote}]++|{$quote}{$quote})*+){$quote}/s", $this->sql, $m, 0, $from) !== 1 || str_contains($m[1], '\\')) {
            $this->take(self::LOST, $at, strlen($this->sql));

            return;
        }
        $this->take(self::QUOTED, $at, $from + strlen($m[0]), str_replace($quote.$quote, $quote, $m[1]));
    }

    // ------------------------------------------------------------------ hiding

    private static function isSecret(string $name): bool
    {
        // app.api-key and x-api-key are such names too
        return array_filter(explode('.', str_replace('-', '_', $name)), fn ($part) => Safe::isSecret($part) || preg_match('/^(proxy_)?authorization$/i', $part)) !== [];
    }

    /** A text that is one word can be the name of a setting, a header or a key in JSON */
    private static function isWord(string $text): bool
    {
        return preg_match('/^[\w.-]{1,64}$/Du', $text) === 1;
    }

    /** Whether the text itself speaks of a secret, as SQL, JSON or a list of settings does */
    private function tells(string $text): bool
    {
        preg_match_all('/[\w$.-]+/u', $text, $words);
        foreach ($words[0] as $word) {
            if (self::isSecret($word) || in_array(mb_strtolower($word), ['bearer', 'basic', ...$this->kept], true)) {
                return true;
            }
        }

        return false;
    }

    /** Letters and digits in one long word: a key or an id, and no name that somebody chose */
    private static function isKey(string $text): bool
    {
        preg_match_all('/[^\s\'"]{16,}/u', $text, $words);
        foreach ($words[0] as $word) {
            if (preg_match('/[a-z]/i', $word) && preg_match_all('/\d/', $word) >= 3) {
                return true;
            }
        }

        return preg_match('/\d{12,}/', $text) === 1;
    }

    private function isText(array $piece): bool
    {
        return $piece[0] === self::TEXT || ($piece[0] === self::QUOTED && $this->known !== null && $piece[1][0] !== '`' && ! isset($this->known[mb_strtolower($piece[2])]));
    }

    /** Whether a piece makes everything around it suspicious */
    private function warns(array $piece): bool
    {
        return match ($piece[0]) {
            self::LOST => true,
            self::NAME => self::isSecret($piece[2]) || in_array(mb_strtolower($piece[2]), $this->kept, true) || preg_match(self::KEYED, $piece[2]) === 1,
            // U&"…" can spell a name that nobody recognizes, and with another sign than \ too
            self::QUOTED => self::isSecret($piece[2]) || in_array(mb_strtolower($piece[2]), $this->kept, true) || preg_match('/^u&/i', $piece[1]) === 1,
            self::TEXT => $piece[2] === "\0" || (self::isWord($piece[2]) && self::isSecret($piece[2])),
            default => false,
        };
    }

    private function hide(bool $own): string
    {
        // create function … as $$ … $$, or as '…'
        $bodies = array_filter($this->pieces, fn ($piece, $at) => $piece[0] === self::TEXT && $piece[2] !== "\0" && in_array($piece[1][0], ['$', "'"], true) && $this->before($at) === 'as', ARRAY_FILTER_USE_BOTH);
        $all = $own || array_filter(array_diff_key($this->pieces, $bodies), $this->warns(...)) !== [];
        $keys = $this->keys();
        $out = '';
        foreach ($this->pieces as $at => $piece) {
            [$kind, $raw, $said] = $piece;
            $out .= match (true) {
                isset($bodies[$at]) => isset($piece[3]) ? $piece[3].$this->inner($said, $all).$piece[3] : "'".str_replace("'", "''", $this->inner($said, $all))."'",
                $kind === self::LOST => self::HIDDEN,
                $kind === self::COMMENT => ! $all && ! $this->tells($said) && ! self::isKey($said) && strpbrk($said, "'\"`$") === false ? $raw : (str_starts_with($raw, '--') ? '-- '.self::HIDDEN : '/* '.self::HIDDEN.' */'),
                $this->isText($piece) => match (true) {
                    $all || isset($keys[$at]) || $said === "\0" => "'".self::HIDDEN."'",
                    // SQL inside of a text, for EXECUTE
                    isset($piece[3]) => $piece[3].$this->inner($said, false).$piece[3],
                    $this->tells($said) => "'".self::HIDDEN."'",
                    default => $raw,
                },
                $kind === self::NUMBER => $all || $said === '' || self::isKey($raw) ? self::HIDDEN : $raw,
                default => $raw,
            };
        }

        return $out;
    }

    private function inner(string $sql, bool $own): string
    {
        return $this->depth >= self::DEEPEST ? self::HIDDEN : (new self($sql, $this->kept, $this->known, $this->depth + 1))->hide($own);
    }

    private function before(int $at): string
    {
        while (--$at >= 0 && in_array($this->pieces[$at][0], [self::SPACE, self::COMMENT], true));

        return $at < 0 ? '' : strtolower($this->pieces[$at][1]);
    }

    /** Texts that are a key, also when it is put together from several: 'a' 'b', or 'a' || 'b' @return array<int,true> */
    private function keys(): array
    {
        $keys = $run = [];
        $said = '';
        foreach ([...$this->pieces, [self::OTHER, ';', ';']] as $at => $piece) {
            if ($this->isText($piece)) {
                $run[$at] = true;
                $said .= $piece[2];
            } elseif (! in_array($piece[0], [self::SPACE, self::COMMENT], true) && $piece[1] !== '|') {
                self::isKey($said) && $keys += $run;
                [$run, $said] = [[], ''];
            }
        }

        return $keys;
    }
}
