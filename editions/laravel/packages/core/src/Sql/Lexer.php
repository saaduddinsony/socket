<?php

namespace Socket\Core\Sql;

/**
 * Cuts Postgres SQL into tokens. Each token is [type, value, start, end], where start and end
 * are byte offsets, so the text a person wrote can be kept as they wrote it.
 *
 *   id     a name without quotes, in lower case      qid   a name in double quotes
 *   str    a string: '..', E'..' or $$..$$           num   a number
 *   op     an operator or a bracket                  param $1
 *   end    the end of the text
 */
final class Lexer
{
    private const OPERATORS = '+-*/<>=~!@#%^&|`?';

    /** @return list<array{0:string,1:string,2:int,3:int}> */
    public static function tokens(string $sql): array
    {
        $tokens = [];
        $i = 0;
        $n = strlen($sql);
        while ($i < $n) {
            $c = $sql[$i];
            if (ctype_space($c)) {
                $i++;
                continue;
            }
            $two = substr($sql, $i, 2);
            if ($two === '--') {
                $end = strpos($sql, "\n", $i);
                $i = $end === false ? $n : $end + 1;
                continue;
            }
            if ($two === '/*') {
                $depth = 1;
                $i += 2;
                while ($i < $n && $depth > 0) {
                    $pair = substr($sql, $i, 2);
                    if ($pair === '/*') {
                        $depth++;
                        $i += 2;
                    } elseif ($pair === '*/') {
                        $depth--;
                        $i += 2;
                    } else {
                        $i++;
                    }
                }
                if ($depth > 0) {
                    throw new SqlError('A comment is not closed', '42601');
                }
                continue;
            }
            $start = $i;
            if ($c === "'") {
                $tokens[] = ['str', self::quoted($sql, $i, "'"), $start, $i];
                continue;
            }
            if (($c === 'e' || $c === 'E') && ($sql[$i + 1] ?? '') === "'") {
                $i++;
                $tokens[] = ['str', self::escaped($sql, $i), $start, $i];
                continue;
            }
            if ($c === '"') {
                $name = self::quoted($sql, $i, '"');
                if ($name === '') {
                    throw new SqlError('A name in quotes is empty', '42601');
                }
                $tokens[] = ['qid', $name, $start, $i];
                continue;
            }
            if ($c === '$') {
                if (preg_match('/\G\$([A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?\$/', $sql, $m, 0, $i)) {
                    $tag = $m[0];
                    $end = strpos($sql, $tag, $i + strlen($tag));
                    if ($end === false) {
                        throw new SqlError("The text that starts with {$tag} is not closed", '42601');
                    }
                    $value = substr($sql, $i + strlen($tag), $end - $i - strlen($tag));
                    $i = $end + strlen($tag);
                    $tokens[] = ['str', $value, $start, $i];
                    continue;
                }
                if (preg_match('/\G\$(\d+)/', $sql, $m, 0, $i)) {
                    $i += strlen($m[0]);
                    $tokens[] = ['param', $m[1], $start, $i];
                    continue;
                }
                throw new SqlError('Unexpected "$"', '42601');
            }
            if (ctype_digit($c) || ($c === '.' && ctype_digit($sql[$i + 1] ?? ''))) {
                preg_match('/\G(\d++(?:(?!\.\.)\.\d*)?|\.\d+)([eE][+-]?\d+)?/', $sql, $m, 0, $i);
                $i += strlen($m[0]);
                $tokens[] = ['num', $m[0], $start, $i];
                continue;
            }
            if (ctype_alpha($c) || $c === '_' || ord($c) >= 0x80) {
                preg_match('/\G[A-Za-z_\x80-\xff][A-Za-z0-9_$\x80-\xff]*/', $sql, $m, 0, $i);
                $i += strlen($m[0]);
                $tokens[] = ['id', strtolower($m[0]), $start, $i];
                continue;
            }
            if ($two === '::' || $two === ':=' || $two === '..') {
                $i += 2;
                $tokens[] = ['op', $two, $start, $i];
                continue;
            }
            if (strpos('()[],;.:', $c) !== false) {
                $i++;
                $tokens[] = ['op', $c, $start, $i];
                continue;
            }
            if (strpos(self::OPERATORS, $c) !== false) {
                $op = '';
                while ($i < $n && strpos(self::OPERATORS, $sql[$i]) !== false) {
                    $next = substr($sql, $i, 2);
                    if ($op !== '' && ($next === '--' || $next === '/*')) {
                        break;
                    }
                    $op .= $sql[$i++];
                }
                // An operator ends in + or - only when it holds one of these characters
                while (strlen($op) > 1 && strpbrk($op, '~!@#%^&|`?') === false && strpos('+-', $op[strlen($op) - 1]) !== false) {
                    $op = substr($op, 0, -1);
                    $i--;
                }
                $tokens[] = ['op', $op === '!=' ? '<>' : $op, $start, $i];
                continue;
            }
            throw new SqlError("Unexpected character \"{$c}\"", '42601');
        }
        $tokens[] = ['end', '', $n, $n];

        return $tokens;
    }

    /** The statements of a script, as text without the semicolon. @return list<string> */
    public static function statements(string $sql): array
    {
        $found = [];
        $start = null;
        $last = 0;
        $depth = 0;
        foreach (self::tokens($sql) as $token) {
            [$type, $value, $from, $to] = $token;
            if ($type === 'op' && $value === '(') {
                $depth++;
            } elseif ($type === 'op' && $value === ')') {
                $depth--;
            }
            if ($type === 'end' || ($type === 'op' && $value === ';' && $depth <= 0)) {
                if ($start !== null) {
                    $found[] = substr($sql, $start, $last - $start);
                }
                $start = null;
                $depth = 0;
                continue;
            }
            $start ??= $from;
            $last = $to;
        }

        return $found;
    }

    private static function quoted(string $sql, int &$i, string $quote): string
    {
        $value = '';
        $n = strlen($sql);
        $i++;
        while (true) {
            $end = strpos($sql, $quote, $i);
            if ($end === false || $end >= $n) {
                throw new SqlError($quote === "'" ? 'A string is not closed' : 'A name in quotes is not closed', '42601');
            }
            $value .= substr($sql, $i, $end - $i);
            $i = $end + 1;
            if (($sql[$i] ?? '') !== $quote) {
                return $value;
            }
            $value .= $quote;
            $i++;
        }
    }

    private static function escaped(string $sql, int &$i): string
    {
        $value = '';
        $n = strlen($sql);
        $i++;
        while ($i < $n) {
            $c = $sql[$i];
            if ($c === "'") {
                if (($sql[$i + 1] ?? '') === "'") {
                    $value .= "'";
                    $i += 2;
                    continue;
                }
                $i++;

                return $value;
            }
            if ($c === '\\') {
                $next = $sql[$i + 1] ?? '';
                $i += 2;
                if ($next === 'u' && preg_match('/\G[0-9A-Fa-f]{4}/', $sql, $m, 0, $i)) {
                    $value .= mb_chr(hexdec($m[0]), 'UTF-8');
                    $i += 4;
                } elseif ($next === 'x' && preg_match('/\G[0-9A-Fa-f]{1,2}/', $sql, $m, 0, $i)) {
                    $value .= chr(hexdec($m[0]));
                    $i += strlen($m[0]);
                } else {
                    $value .= ['n' => "\n", 't' => "\t", 'r' => "\r", 'b' => "\x08", 'f' => "\x0c"][$next] ?? $next;
                }
                continue;
            }
            $value .= $c;
            $i++;
        }
        throw new SqlError('A string is not closed', '42601');
    }
}
