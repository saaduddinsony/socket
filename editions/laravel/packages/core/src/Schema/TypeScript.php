<?php

namespace Socket\Core\Schema;

use Socket\Core\Sql\Types;

/** The tables, views and functions of a project as TypeScript types, in the form that supabase-js takes. */
final class TypeScript
{
    private const NONE = '{ [_ in never]: never }';

    public function __construct(private Catalog $catalog) {}

    /** @param list<string> $schemas */
    public function write(array $schemas): string
    {
        $all = '';
        $constants = '';
        foreach ($schemas as $schema) {
            $all .= '  '.self::key($schema).': '.$this->schema($schema)."\n";
            $enums = '';
            foreach ($this->enums($schema) as $name => $values) {
                $enums .= '      '.self::key($name).': ['.implode(', ', array_map(self::text(...), $values))."],\n";
            }
            $constants .= '  '.self::key($schema).": {\n    Enums: {".($enums === '' ? '' : "\n{$enums}    ")."},\n  },\n";
        }

        return "export type Json =\n  | string\n  | number\n  | boolean\n  | null\n  | { [key: string]: Json | undefined }\n  | Json[]\n\nexport type Database = {\n"
            ."  // This tells createClient which version of the Data API it talks to\n  __InternalSupabase: {\n    PostgrestVersion: \"12.2\"\n  }\n{$all}}\n".self::HELPERS
            ."\nexport const Constants = {\n{$constants}} as const\n";
    }

    private static function text(string $text): string
    {
        return json_encode($text, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    }

    private static function key(string $name): string
    {
        return preg_match('/^[A-Za-z_$][A-Za-z0-9_$]*$/D', $name) ? $name : self::text($name);
    }

    /** @return array<string,list<string>> */
    private function enums(string $schema): array
    {
        return $this->in($schema, $this->catalog->enums);
    }

    /** What lies in a schema, by its bare name, in order */
    private function in(string $schema, array $things): array
    {
        $found = [];
        foreach ($things as $key => $thing) {
            [$from, $name] = explode('.', $key, 2);
            if ($from === $schema) {
                $found[$name] = $thing;
            }
        }
        ksort($found);

        return $found;
    }

    /** @param array<string,string> $parts */
    private static function block(array $parts, int $deep): string
    {
        $space = str_repeat('  ', $deep);

        return $parts === [] ? self::NONE : "{\n".implode('', array_map(fn ($name, $type) => "{$space}  {$name}: {$type}\n", array_keys($parts), $parts))."{$space}}";
    }

    private function schema(string $schema): string
    {
        $tables = $views = [];
        foreach ($this->catalog->of($schema) as $table) {
            $table['kind'] === 'view' ? $views[$table['name']] = $table : $tables[$table['name']] = $table;
        }
        ksort($tables);
        ksort($views);
        $keys = fn (array $items) => array_combine(array_map(fn ($one) => self::key($one), array_map(fn ($one) => strval($one), array_keys($items))), $items);
        $functions = [];
        foreach ($this->in($schema, $this->catalog->functions) as $name => $overloads) {
            $ways = array_values(array_unique(array_filter(array_map($this->called(...), $overloads))));
            if ($ways !== []) {
                $functions[self::key($name)] = count($ways) === 1 ? $ways[0] : "\n        | ".implode("\n        | ", $ways);
            }
        }

        return self::block([
            'Tables' => self::block($keys(array_map($this->table(...), $tables)), 2),
            'Views' => self::block($keys(array_map($this->view(...), $views)), 2),
            'Functions' => self::block($functions, 2),
            'Enums' => self::block($keys(array_map(fn ($values) => implode(' | ', array_map(fn ($one) => self::text($one), $values)) ?: 'never', $this->enums($schema))), 2),
            'CompositeTypes' => self::block($keys(array_map(fn ($fields) => self::block($keys(array_map(fn ($type) => $this->type($type).' | null', $fields)), 3), $this->in($schema, $this->catalog->composites))), 2),
        ], 1);
    }

    private function row(array $columns): array
    {
        $row = [];
        foreach ($columns as $name => $column) {
            $row[self::key($name)] = $this->type($column['type']).($column['nullable'] ? ' | null' : '');
        }
        ksort($row);

        return $row;
    }

    private function table(array $table): string
    {
        $insert = $update = [];
        foreach ($table['columns'] as $name => $column) {
            $key = self::key($name);
            $fixed = $column['generated'] !== null || $column['identity'] === 'always';
            $type = $fixed ? 'never' : $this->type($column['type']).($column['nullable'] ? ' | null' : '');
            $update["{$key}?"] = $type;
            $insert[$fixed || $column['nullable'] || $column['default'] !== null || $column['identity'] !== null ? "{$key}?" : $key] = $type;
        }
        ksort($insert);
        ksort($update);

        return self::block(['Row' => self::block($this->row($table['columns']), 4), 'Insert' => self::block($insert, 4), 'Update' => self::block($update, 4), 'Relationships' => $this->relations($table)], 3);
    }

    private function view(array $view): string
    {
        return self::block(['Row' => self::block($this->row(array_map(fn ($column) => ['nullable' => true] + $column, $view['columns'])), 4), 'Relationships' => '[]'], 3);
    }

    private function relations(array $table): string
    {
        $list = fn (array $names) => '['.implode(', ', array_map(self::text(...), $names)).']';
        $same = function (array $a, array $b) {
            sort($a);
            sort($b);

            return $a === $b;
        };
        $all = '';
        foreach ($table['fks'] as $key) {
            if ($key['ref'][0] !== $table['schema']) {
                continue; // The types know relationships within a schema only
            }
            $one = $same($table['pk'], $key['columns']) || array_filter($table['unique'], fn ($unique) => $same($unique['columns'], $key['columns'])) !== [];
            $all .= "          {\n            foreignKeyName: ".self::text($key['name'])."\n            columns: {$list($key['columns'])}\n            isOneToOne: ".($one ? 'true' : 'false')
                ."\n            referencedRelation: ".self::text($key['ref'][1])."\n            referencedColumns: {$list($key['refcols'])}\n          },\n";
        }

        return $all === '' ? '[]' : "[\n{$all}        ]";
    }

    private function called(array $function): ?string
    {
        if ($function['returns'] === 'trigger' || $function['off'] !== null) {
            return null;
        }
        $args = [];
        foreach ($function['args'] as $arg) {
            if (in_array($arg['mode'], ['out', 'table'], true)) {
                continue;
            }
            if ($arg['name'] === null) {
                return null; // The Data API calls by name
            }
            $args[] = self::key($arg['name']).($arg['default'] === null ? '' : '?').': '.$this->type($arg['type']);
        }
        $table = $this->catalog->find(...(str_contains($function['returns'], '.') ? explode('.', $function['returns'], 2) : ['public', $function['returns']]));
        $returns = match (true) {
            ! empty($function['table']) => '{ '.implode('; ', array_map(fn ($field) => self::key($field['name']).': '.$this->type($field['type']), $function['table'])).' }',
            $table !== null => 'Database['.self::text($table['schema']).']['.($table['kind'] === 'view' ? '"Views"' : '"Tables"').']['.self::text($table['name']).']["Row"]',
            $function['returns'] === 'void' => 'undefined',
            default => $this->type($function['returns']),
        };

        return '{ Args: '.($args === [] ? 'never' : '{ '.implode('; ', $args).' }').'; Returns: '.($function['setof'] ? "{$returns}[]" : $returns).' }';
    }

    private function type(string $type): string
    {
        $element = Types::element($type);
        if ($element !== null) {
            $inner = $this->type($element);

            return (str_contains($inner, ' ') ? "({$inner})" : $inner).'[]';
        }
        [$schema, $name] = str_contains($type, '.') ? explode('.', $type, 2) : ['public', $type];
        if ($this->catalog->enumOf($type) !== null) {
            return 'Database['.self::text($schema).']["Enums"]['.self::text($name).']';
        }
        if (isset($this->catalog->composites["{$schema}.{$name}"])) {
            return 'Database['.self::text($schema).']["CompositeTypes"]['.self::text($name).']';
        }

        return match (Types::kind($type)) {
            'int', 'num', 'float' => 'number',
            'bool' => 'boolean',
            'json' => 'Json',
            default => in_array(strtolower($type), ['record', 'anyelement', 'unknown'], true) ? 'Record<string, unknown>' : 'string',
        };
    }

    /** Short names for the parts above. Apps write Tables<"books">, TablesInsert<"books"> and so on. */
    private const HELPERS = <<<'TS'

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals["public"]

export type Tables<
  Name extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends Name extends { schema: keyof DatabaseWithoutInternals }
    ? keyof (DatabaseWithoutInternals[Name["schema"]]["Tables"] &
        DatabaseWithoutInternals[Name["schema"]]["Views"])
    : never = never,
> = Name extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[Name["schema"]]["Tables"] &
      DatabaseWithoutInternals[Name["schema"]]["Views"])[TableName] extends { Row: infer R }
    ? R
    : never
  : Name extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[Name] extends { Row: infer R }
      ? R
      : never
    : never

export type TablesInsert<
  Name extends keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends Name extends { schema: keyof DatabaseWithoutInternals }
    ? keyof DatabaseWithoutInternals[Name["schema"]]["Tables"]
    : never = never,
> = Name extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[Name["schema"]]["Tables"][TableName] extends { Insert: infer I }
    ? I
    : never
  : Name extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][Name] extends { Insert: infer I }
      ? I
      : never
    : never

export type TablesUpdate<
  Name extends keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends Name extends { schema: keyof DatabaseWithoutInternals }
    ? keyof DatabaseWithoutInternals[Name["schema"]]["Tables"]
    : never = never,
> = Name extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[Name["schema"]]["Tables"][TableName] extends { Update: infer U }
    ? U
    : never
  : Name extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][Name] extends { Update: infer U }
      ? U
      : never
    : never

export type Enums<
  Name extends keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends Name extends { schema: keyof DatabaseWithoutInternals }
    ? keyof DatabaseWithoutInternals[Name["schema"]]["Enums"]
    : never = never,
> = Name extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[Name["schema"]]["Enums"][EnumName]
  : Name extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][Name]
    : never

export type CompositeTypes<
  Name extends keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  TypeName extends Name extends { schema: keyof DatabaseWithoutInternals }
    ? keyof DatabaseWithoutInternals[Name["schema"]]["CompositeTypes"]
    : never = never,
> = Name extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[Name["schema"]]["CompositeTypes"][TypeName]
  : Name extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][Name]
    : never

TS;
}
