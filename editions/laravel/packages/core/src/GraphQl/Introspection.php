<?php

namespace Socket\Core\GraphQl;

/** What the types are, for tools that ask: __schema and __type. */
final class Introspection
{
    /** Types lead to types without end. More than this is no tool's question. */
    private const MOST = 500_000;

    private int $said = 0;

    private \Closure $flat;

    private \Closure $plain;

    public function __construct(private Schema $schema) {}

    public function schema(array $sel, \Closure $flat, \Closure $plain): array
    {
        [$this->flat, $this->plain] = [$flat, $plain];

        return $this->answer('__Schema', [
            'description' => null,
            'types' => fn () => array_map(fn ($name) => $this->describe($name), $this->schema->all()),
            'queryType' => fn () => $this->describe('Query'),
            'mutationType' => fn () => $this->schema->type('Mutation') === null ? null : $this->describe('Mutation'),
            'subscriptionType' => null,
            'directives' => fn () => array_map(fn ($name, $about) => ['__Directive', [
                'name' => $name, 'description' => $about, 'locations' => ['FIELD', 'FRAGMENT_SPREAD', 'INLINE_FRAGMENT'], 'isRepeatable' => false, 'args' => fn () => [$this->input('if', 'Boolean!')],
            ]], ['include', 'skip'], ['Directs the executor to include this field or fragment only when the `if` argument is true', 'Directs the executor to skip this field or fragment when the `if` argument is true']),
        ], $sel);
    }

    public function type(string $name, array $sel, \Closure $flat, \Closure $plain): ?array
    {
        [$this->flat, $this->plain] = [$flat, $plain];
        $type = $this->describe($name);

        return $type === null ? null : $this->answer(...[...$type, $sel]);
    }

    /** @param array<string,mixed> $values an entry is a value, [type, values], a list of those, or a closure that gives one */
    private function answer(string $type, array $values, array $sel): array
    {
        $answer = [];
        foreach (($this->flat)($sel, $type) as $field) {
            if (++$this->said > self::MOST) {
                throw new Problem('The query asks for too much of the schema');
            }
            ['key' => $key, 'name' => $name] = $field;
            if ($name === '__typename') {
                $answer[$key] = $type;

                continue;
            }
            if (! array_key_exists($name, $values)) {
                throw new Problem("Unknown field \"{$name}\" on type {$type}");
            }
            $value = $values[$name];
            if ($value instanceof \Closure) {
                $old = isset($field['args']['includeDeprecated']) && ($this->plain)($field['args']['includeDeprecated']) === true;
                $value = $value($old);
            }
            $below = fn (array $item) => $this->answer($item[0], $item[1], $field['sel'] ?? throw new Problem("Field \"{$name}\" of type \"{$type}\" must have a selection of subfields"));
            $now = match (true) {
                self::isItem($value) => $below($value),
                is_array($value) && self::isItem($value[0] ?? null) => array_map($below, $value),
                default => $value,
            };
            $answer[$key] = isset($answer[$key]) && is_array($now) ? self::merged($answer[$key], $now) : $now;
        }

        return $answer;
    }

    private static function isItem(mixed $value): bool
    {
        return is_array($value) && count($value) === 2 && is_string($value[0] ?? null) && str_starts_with($value[0], '__') && is_array($value[1] ?? null);
    }

    private static function merged(array $one, array $other): array
    {
        foreach ($other as $key => $value) {
            $one[$key] = isset($one[$key]) && is_array($one[$key]) && is_array($value) ? self::merged($one[$key], $value) : $value;
        }

        return $one;
    }

    private function describe(string $name): ?array
    {
        $type = $this->schema->type($name);
        if ($type === null) {
            return null;
        }
        $list = fn (bool $here, \Closure $items) => $here ? $items : null;

        return ['__Type', [
            'kind' => $type['kind'], 'name' => $type['name'], 'description' => $type['about'], 'specifiedByURL' => null, 'isOneOf' => false, 'ofType' => null,
            'fields' => $list(isset($type['fields']), fn () => array_map(fn ($name, $field) => ['__Field', [
                'name' => $name, 'description' => $field['about'] ?? null, 'isDeprecated' => false, 'deprecationReason' => null,
                'args' => fn () => array_map($this->input(...), array_keys($field['args'] ?? []), $field['args'] ?? []), 'type' => fn () => $this->refer($field['type']),
            ]], array_keys($type['fields']), $type['fields'])),
            'inputFields' => $list(isset($type['input']), fn () => array_map($this->input(...), array_keys($type['input']), $type['input'])),
            'enumValues' => $list(isset($type['values']), fn () => array_map(fn ($value) => ['__EnumValue', ['name' => $value, 'description' => null, 'isDeprecated' => false, 'deprecationReason' => null]], $type['values'])),
            'interfaces' => $list(isset($type['fields']), fn () => array_map($this->describe(...), $type['interfaces'] ?? [])),
            'possibleTypes' => $list(isset($type['possible']), fn () => array_map($this->describe(...), $type['possible'])),
        ]];
    }

    private function input(string $name, string $type): array
    {
        [$type, $default] = explode(' = ', $type) + [1 => null];

        return ['__InputValue', ['name' => $name, 'description' => null, 'type' => fn () => $this->refer($type), 'defaultValue' => $default, 'isDeprecated' => false, 'deprecationReason' => null]];
    }

    /** A type as it is written, layer by layer */
    private function refer(string $type): array
    {
        $around = ['name' => null, 'description' => null, 'specifiedByURL' => null, 'isOneOf' => false, 'fields' => null, 'inputFields' => null, 'enumValues' => null, 'interfaces' => null, 'possibleTypes' => null];
        if (str_ends_with($type, '!')) {
            return ['__Type', ['kind' => 'NON_NULL', 'ofType' => fn () => $this->refer(substr($type, 0, -1))] + $around];
        }
        if ($type[0] === '[') {
            return ['__Type', ['kind' => 'LIST', 'ofType' => fn () => $this->refer(substr($type, 1, -1))] + $around];
        }

        return $this->describe($type);
    }
}
