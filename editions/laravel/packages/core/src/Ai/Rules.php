<?php

namespace Socket\Core\Ai;

/**
 * Rules that say no to a tool: "query CONTAINS 'drop'", or the same as field, operator and value.
 * The field is one of the tool's arguments, also inside another ("data.price"), and "input" is all of them.
 * Letters count the same large and small, so that a rule against DROP stops drop too.
 */
final class Rules
{
    private const OPERATORS = ['NOT CONTAINS', 'CONTAINS', 'NOT EQUALS', 'EQUALS', 'STARTS WITH', 'ENDS WITH', 'MATCHES', 'NOT IN', 'IN', '!=', '>=', '<=', '==', '=', '>', '<'];

    /** @return array{0:string,1:string,2:string} field, operator and value */
    private static function read(array $rule): array
    {
        if (isset($rule['condition'])) {
            $text = is_string($rule['condition']) ? trim($rule['condition']) : '';
            $words = implode('|', array_map(fn ($one) => str_replace(' ', '[ _]+', preg_quote($one, '/')), self::OPERATORS));
            if (! preg_match('/^([A-Za-z_][\w.-]*)\s*(?:(?<=\s)('.$words.')(?=[\s\'"])|([!<>=]=?))\s*(.+)$/is', $text, $m)) {
                throw new \InvalidArgumentException("Could not read the condition \"{$text}\". Write it like: query CONTAINS 'DROP'");
            }
            $rule = ['field' => $m[1], 'operator' => $m[2] !== '' ? $m[2] : $m[3], 'value' => preg_match('/^([\'"])(.*)\1$/s', trim($m[4]), $quoted) ? $quoted[2] : trim($m[4])];
        }
        $field = $rule['field'] ?? null;
        $operator = strtoupper(preg_replace('/[\s_]+/', ' ', trim((string) (is_scalar($rule['operator'] ?? null) ? $rule['operator'] : ''))));
        $value = $rule['value'] ?? null;
        if (! is_string($field) || trim($field) === '' || ! is_scalar($value) || (string) $value === '') {
            throw new \InvalidArgumentException('A rule needs a field, an operator and a value');
        }
        if (! in_array($operator, self::OPERATORS, true)) {
            throw new \InvalidArgumentException("Unknown operator \"{$operator}\". Known are ".implode(', ', self::OPERATORS));
        }
        if ($operator === 'MATCHES' && @preg_match(self::pattern((string) $value), '') === false) {
            throw new \InvalidArgumentException("\"{$value}\" is not a regular expression");
        }

        return [trim($field), $operator, (string) $value];
    }

    /** What is wrong with a rule, or null */
    public static function wrong(mixed $rule): ?string
    {
        if (! is_array($rule)) {
            return 'A rule must be an object';
        }
        try {
            self::read($rule);
        } catch (\InvalidArgumentException $error) {
            return $error->getMessage();
        }

        return null;
    }

    private static function pattern(string $value): string
    {
        return '~'.str_replace('~', '\~', $value).'~iu';
    }

    /** Whether the arguments of a call are what the rule is about */
    public static function hits(array $rule, array $input): bool
    {
        [$field, $operator, $value] = self::read($rule);
        $given = $input;
        foreach (array_key_exists($field, $input) ? [$field] : explode('.', $field) as $step) {
            $given = is_array($given) ? $given[$step] ?? null : null;
        }
        if ($given === null && $field === 'input') {
            $given = $input;
        }
        $text = is_string($given) ? $given : (is_bool($given) ? ($given ? 'true' : 'false') : (is_array($given) ? (string) json_encode($given, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) : (string) $given));
        $low = mb_strtolower($text);
        $want = mb_strtolower($value);
        $list = fn () => array_map(fn ($one) => trim($one, " \t\n\"'"), explode(',', trim($want, '[]()')));
        $matches = fn () => match (preg_match(self::pattern($value), $text)) {
            // It ran out of patience. In doubt the rule holds.
            false => true,
            default => (bool) preg_match(self::pattern($value), $text),
        };

        return match ($operator) {
            'CONTAINS' => str_contains($low, $want),
            'NOT CONTAINS' => ! str_contains($low, $want),
            'EQUALS', '=', '==' => $low === $want,
            'NOT EQUALS', '!=' => $low !== $want,
            'STARTS WITH' => str_starts_with(ltrim($low), $want),
            'ENDS WITH' => str_ends_with(rtrim($low), $want),
            'IN' => in_array($low, $list(), true),
            'NOT IN' => ! in_array($low, $list(), true),
            'MATCHES' => $matches(),
            '>' => is_numeric($text) && (float) $text > (float) $value,
            '<' => is_numeric($text) && (float) $text < (float) $value,
            '>=' => is_numeric($text) && (float) $text >= (float) $value,
            '<=' => is_numeric($text) && (float) $text <= (float) $value,
        };
    }

    /** @param list<array> $rules @return ?array{action:string,message:string} what the first rule that is hit says */
    public static function first(array $rules, array $input): ?array
    {
        foreach ($rules as $rule) {
            try {
                $hit = self::hits($rule, $input);
            } catch (\InvalidArgumentException) {
                // A rule that nobody can read any more still means that something was not allowed
                $hit = true;
            }
            if ($hit) {
                $action = $rule['action'] ?? 'deny';
                if ($action === 'allow') {
                    return null;
                }
                $message = $rule['message'] ?? '';

                return ['action' => in_array($action, ['require_approval', 'approval', 'ask'], true) ? 'ask' : 'deny', 'message' => is_string($message) && $message !== '' ? $message : 'A rule of this agent does not allow this'];
            }
        }

        return null;
    }
}
