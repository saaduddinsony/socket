<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Fail;

/** The fields that somebody wants out of a document, and what a model found for them */
final class Shape
{
    private const TYPES = ['string', 'number', 'boolean', 'array', 'object'];

    /** @param list<array{name:string,type:string,about:string,examples:list<mixed>,default:mixed,fields:list<array>,items:?array}> $fields */
    private function __construct(private array $fields) {}

    private static function bad(string $message): never
    {
        throw new Fail(400, 'bad_request', $message);
    }

    /** Reads {"name": {"type": …}}, {"fields": [{"name": …}]} and a usual JSON schema with "properties" */
    public static function of(mixed $schema): self
    {
        $count = 0;
        $fields = is_array($schema) ? self::fields($schema, 'json_schema', 1, $count) : [];
        $fields !== [] || self::bad('indexing_config.json_schema is required: name at least one field to take out of each document');

        return new self($fields);
    }

    /** @return list<array> */
    private static function fields(array $given, string $at, int $deep, int &$count): array
    {
        $deep <= 6 || self::bad("{$at} goes too deep: at most 6 levels");
        if (is_array($given['fields'] ?? null) && array_is_list($given['fields'])) {
            $given = array_map(fn ($one) => is_array($one) ? [$one['name'] ?? null, $one] : self::bad("{$at}.fields must hold objects"), $given['fields']);
        } else {
            ($given['type'] ?? null) === 'object' && is_array($given['properties'] ?? null) && $given = $given['properties'];
            $given = array_map(fn ($name) => [(string) $name, $given[$name]], array_keys($given));
        }
        $fields = [];
        foreach ($given as [$name, $one]) {
            is_string($name) && trim($name) !== '' && mb_strlen($name) <= 100 || self::bad("Every field of {$at} needs a name of at most 100 letters");
            isset($fields[$name]) && self::bad("{$at} names '{$name}' twice");
            ++$count <= 200 || self::bad('json_schema takes at most 200 fields');
            is_array($one) || self::bad("{$at}.{$name} must be an object with a type");
            $fields[$name] = ['name' => $name] + self::one($one, "{$at}.{$name}", $deep, $count);
        }

        return array_values($fields);
    }

    private static function one(array $given, string $at, int $deep, int &$count): array
    {
        $type = $given['type'] ?? 'string';
        is_array($type) && $type = array_values(array_diff($type, ['null']))[0] ?? 'string';
        $type === 'integer' && $type = 'number';
        in_array($type, self::TYPES, true) || self::bad("{$at}.type must be one of: ".implode(', ', self::TYPES));
        $about = $given['description'] ?? '';
        is_string($about) && strlen($about) <= 5000 || self::bad("{$at}.description must be a text of at most 5000 bytes");
        $examples = $given['examples'] ?? [];
        is_array($examples) || self::bad("{$at}.examples must be a list");
        $inner = $given['fields'] ?? $given['properties'] ?? [];
        is_array($inner) || self::bad("{$at}.properties must be an object");
        $items = null;
        if ($type === 'array') {
            $items = $given['items'] ?? ['type' => 'string'];
            is_array($items) || self::bad("{$at}.items must be an object with a type");
            $deep < 6 || self::bad("{$at} goes too deep: at most 6 levels");
            $items = self::one($items, "{$at}.items", $deep + 1, $count);
        }

        return ['type' => $type, 'about' => trim($about), 'examples' => array_slice(array_values($examples), 0, 10), 'default' => $given['default'] ?? null, 'fields' => $type === 'object' && $inner !== [] ? self::fields(isset($given['fields']) ? ['fields' => $inner] : ['type' => 'object', 'properties' => $inner], $at, $deep + 1, $count) : [], 'items' => $items];
    }

    /** The fields as a model reads them */
    public function described(): string
    {
        return self::lines($this->fields, 0);
    }

    private static function lines(array $fields, int $in): string
    {
        return "{\n".implode(",\n", array_map(fn ($field) => str_repeat('  ', $in + 1).json_encode($field['name'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES).': '.self::value($field, $in + 1), $fields))."\n".str_repeat('  ', $in).'}';
    }

    private static function value(array $field, int $in): string
    {
        $say = implode('. ', array_filter([rtrim($field['about'], '. '), $field['examples'] === [] ? '' : 'Examples: '.implode(', ', array_map(fn ($one) => is_string($one) ? $one : json_encode($one, JSON_UNESCAPED_UNICODE), $field['examples']))]));
        $say = $say === '' ? '' : ": {$say}";

        return match ($field['type']) {
            'object' => ($field['fields'] === [] ? '<object' : self::lines($field['fields'], $in).' <object').$say.'>',
            'array' => '['.self::value($field['items'], $in).", …] <list{$say}>",
            default => "<{$field['type']}{$say}>",
        };
    }

    /** What a model said, with only the fields that were asked for, each of its own type */
    public function fit(mixed $said): array
    {
        return self::fitted($this->fields, is_array($said) ? $said : []);
    }

    private static function fitted(array $fields, array $said): array
    {
        $fit = [];
        foreach ($fields as $field) {
            $fit[$field['name']] = self::typed($field, $said[$field['name']] ?? null);
        }

        return $fit;
    }

    private static function typed(array $field, mixed $value): mixed
    {
        if ($value === null) {
            return null;
        }
        $text = is_scalar($value) && ! is_bool($value) ? trim((string) $value) : (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        // 1,250.00 is a number too, to whoever wrote the document
        $number = $field['type'] === 'number' ? preg_replace('/(?<=\d)[, \x{a0}](?=\d{3}(\D|$))/u', '', $text) : '';

        return match ($field['type']) {
            'boolean' => is_bool($value) ? $value : (['true' => true, 'yes' => true, '1' => true, 'false' => false, 'no' => false, '0' => false][strtolower($text)] ?? null),
            'number' => is_numeric($number) && is_finite((float) $number) ? $number + 0 : null,
            'array' => array_values(array_filter(array_map(fn ($one) => self::typed($field['items'], $one), array_slice(is_array($value) && array_is_list($value) ? $value : [$value], 0, 5000)), fn ($one) => ! self::nothing($one))),
            'object' => ! is_array($value) ? null : ($field['fields'] === [] ? $value : self::fitted($field['fields'], $value)),
            default => $text === '' ? null : mb_strcut($text, 0, 20_000),
        };
    }

    private static function nothing(mixed $value): bool
    {
        return $value === null || $value === '' || $value === [] || (is_array($value) && array_filter($value, fn ($one) => ! self::nothing($one)) === []);
    }

    /** What two parts of one document say. Lists are joined, and of a single value the later part has the last word. */
    public static function joined(array $before, array $now): array
    {
        foreach ($now as $name => $value) {
            $was = $before[$name] ?? null;
            if (self::nothing($value)) {
                $before[$name] = $was ?? $value;
            } elseif (is_array($value) && is_array($was) && $was !== []) {
                $before[$name] = array_is_list($value) && array_is_list($was) ? self::together($was, $value) : self::joined($was, $value);
            } else {
                $before[$name] = $value;
            }
        }

        return $before;
    }

    /** The parts of a document overlap, so the same thing may be seen twice, and once only in half */
    private static function together(array $list, array $more): array
    {
        foreach ($more as $one) {
            foreach ($list as $at => $known) {
                if (self::within($one, $known)) {
                    continue 2;
                }
                if (self::within($known, $one)) {
                    $list[$at] = $one;

                    continue 2;
                }
            }
            $list[] = $one;
        }

        return $list;
    }

    private static function within(mixed $one, mixed $other): bool
    {
        if (! is_array($one) || ! is_array($other) || array_is_list($one) || array_is_list($other)) {
            return is_string($one) && is_string($other) ? mb_strtolower($one) === mb_strtolower($other) : $one == $other;
        }
        foreach ($one as $name => $value) {
            if (! self::nothing($value) && ! self::within($value, $other[$name] ?? null)) {
                return false;
            }
        }

        return true;
    }

    /** With what stands for a field that the document says nothing of */
    public function whole(array $found): array
    {
        return self::filled($this->fields, $found);
    }

    private static function filled(array $fields, array $found): array
    {
        foreach ($fields as $field) {
            $value = $found[$field['name']] ?? null;
            if ($field['type'] === 'object' && $field['fields'] !== []) {
                $value = self::filled($field['fields'], is_array($value) ? $value : []);
            } elseif ($value === null) {
                $value = self::typed($field, $field['default']) ?? ($field['type'] === 'array' ? [] : null);
            }
            $found[$field['name']] = $value;
        }

        return $found;
    }

    /** Only the single values, which a later part may know better */
    public static function single(array $found): array
    {
        return array_filter($found, fn ($value) => ! self::nothing($value) && ! (is_array($value) && array_is_list($value)));
    }
}
