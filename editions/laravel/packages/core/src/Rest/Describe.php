<?php

namespace Socket\Core\Rest;

use Socket\Core\Project;
use Socket\Core\Sql\Types;

/** The description of the Data API that tools read to make types and forms. */
final class Describe
{
    public function __construct(private Project $project) {}

    private function type(string $type): array
    {
        $catalog = $this->project->catalog();
        $element = Types::element($type);
        if ($element !== null) {
            return ['type' => 'array', 'items' => array_diff_key($this->type($element), ['format' => 1]), 'format' => $type];
        }
        $enum = $catalog->enumOf($type);
        if ($enum !== null) {
            return ['type' => 'string', 'enum' => $enum, 'format' => str_contains($type, '.') ? $type : "public.{$type}"];
        }

        return array_filter(['type' => match (Types::kind($type)) {
            'int' => 'integer', 'num', 'float' => 'number', 'bool' => 'boolean', 'json' => null, default => 'string'
        }, 'format' => $type]);
    }

    /** Only what the caller has rights on is named */
    public function openApi(string $schema, \Socket\Core\Caller $caller): array
    {
        $catalog = $this->project->catalog();
        $paths = ['/' => ['get' => ['tags' => ['Introspection'], 'summary' => 'OpenAPI description (this document)', 'produces' => ['application/openapi+json', 'application/json'], 'responses' => ['200' => ['description' => 'OK']]]]];
        $definitions = [];
        foreach (array_filter($catalog->of($schema), fn ($table) => ! isset($table['part'])) as $table) {
            if (array_filter(['select', 'insert', 'update', 'delete'], fn ($right) => $catalog->isGranted("{$schema}.{$table['name']}", $caller->role, $right)) === []) {
                continue;
            }
            $properties = [];
            $required = [];
            foreach ($table['columns'] as $name => $column) {
                $notes = [];
                if (in_array($name, $table['pk'], true)) {
                    $notes[] = 'This is a Primary Key.<pk/>';
                }
                foreach ($table['fks'] as $foreign) {
                    $at = array_search($name, $foreign['columns'], true);
                    if ($at !== false) {
                        $notes[] = "This is a Foreign Key to `{$foreign['ref'][1]}.{$foreign['refcols'][$at]}`.<fk table='{$foreign['ref'][1]}' column='{$foreign['refcols'][$at]}'/>";
                    }
                }
                $properties[$name] = $this->type($column['type']) + array_filter([
                    'description' => trim(($column['comment'] ?? '').($notes === [] ? '' : "\n\nNote:\n".implode("\n", $notes))) ?: null,
                    'default' => $column['default'],
                ], fn ($value) => $value !== null);
                if (! $column['nullable'] || in_array($name, $table['pk'], true)) {
                    $required[] = $name;
                }
            }
            $definitions[$table['name']] = array_filter(['description' => $table['comment'], 'required' => $required, 'type' => 'object', 'properties' => (object) $properties], fn ($value) => $value !== null && $value !== []);
            $body = ['name' => 'body', 'in' => 'body', 'required' => false, 'schema' => ['$ref' => "#/definitions/{$table['name']}"]];
            $answer = fn (string $status, string $text) => [$status => ['description' => $text]];
            $filters = array_map(fn ($name) => ['name' => $name, 'in' => 'query', 'required' => false, 'type' => 'string', 'format' => $table['columns'][$name]['type']], array_keys($table['columns']));
            $paths["/{$table['name']}"] = ['get' => ['tags' => [$table['name']], 'parameters' => $filters, 'responses' => ['200' => ['description' => 'OK', 'schema' => ['type' => 'array', 'items' => ['$ref' => "#/definitions/{$table['name']}"]]]]]]
                + ($table['kind'] === 'view' ? [] : [
                    'post' => ['tags' => [$table['name']], 'parameters' => [$body], 'responses' => $answer('201', 'Created')],
                    'patch' => ['tags' => [$table['name']], 'parameters' => [...$filters, $body], 'responses' => $answer('204', 'No Content')],
                    'delete' => ['tags' => [$table['name']], 'parameters' => $filters, 'responses' => $answer('204', 'No Content')],
                ]);
        }
        foreach ($catalog->functions as $key => $overloads) {
            [$from, $name] = explode('.', $key, 2);
            $function = $overloads[0];
            if ($from !== $schema || $function['returns'] === 'trigger' || $function['off'] !== null || (! $caller->isService() && array_intersect([$caller->role, 'public'], $function['grants'] ?? []) === [])) {
                continue;
            }
            $properties = [];
            $required = [];
            foreach ($function['args'] as $arg) {
                if ($arg['mode'] !== 'out' && $arg['name'] !== null) {
                    $properties[$arg['name']] = $this->type($arg['type']);
                    if ($arg['default'] === null) {
                        $required[] = $arg['name'];
                    }
                }
            }
            $paths["/rpc/{$name}"] = ['post' => ['tags' => ["(rpc) {$name}"], 'parameters' => [['name' => 'args', 'in' => 'body', 'required' => true,
                'schema' => ['type' => 'object', 'properties' => (object) $properties] + ($required === [] ? [] : ['required' => $required])]], 'responses' => ['200' => ['description' => 'OK']]]];
        }

        return [
            'swagger' => '2.0', 'info' => ['title' => $this->project->config['name'], 'description' => 'The Data API of a Socket project', 'version' => '12.2'],
            'host' => parse_url($this->project->url(), PHP_URL_HOST), 'basePath' => rtrim((string) parse_url($this->project->url(), PHP_URL_PATH), '/').'/rest/v1', 'schemes' => [parse_url($this->project->url(), PHP_URL_SCHEME)],
            'consumes' => ['application/json', 'text/csv'], 'produces' => ['application/json', 'text/csv'],
            'paths' => $paths, 'definitions' => (object) $definitions,
        ];
    }
}
