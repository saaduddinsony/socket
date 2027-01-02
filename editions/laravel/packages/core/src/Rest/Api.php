<?php

namespace Socket\Core\Rest;

use Socket\Core\Access;
use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;
use Socket\Core\Engine\Engine;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Values;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Support\Json;
use Socket\Core\Support\JsonObject;

/** The Data API at /rest/v1: PostgREST's addresses, headers and errors. */
final class Api
{
    private Engine $engine;

    private Caller $caller;

    private Request $request;

    /** @var array<string,string> */
    private array $prefer = [];

    public function __construct(private Project $project)
    {
        $this->engine = $project->engine();
    }

    public function handle(Request $request): Reply
    {
        $this->request = $request;
        $this->caller = (new Access($this->project))->caller($request);
        try {
            return $this->answer();
        } catch (Fail $fail) {
            return Reply::json(['code' => $fail->errorCode, 'details' => $fail->details, 'hint' => $fail->hint, 'message' => $fail->getMessage()], $fail->status, $fail->headers);
        } catch (SqlError|DbError $error) {
            return self::error($error, $this->caller, $this->project);
        }
    }

    public static function error(SqlError|DbError $error, Caller $caller, Project $project): Reply
    {
        $code = $error->sqlstate;
        $status = self::status($code, $caller);
        if ($status >= 500) {
            $project->host?->log('rest', 'error', $error->getMessage(), ['code' => $code]);
        }

        return Reply::json(['code' => $code, 'details' => $error->details, 'hint' => $error->hint, 'message' => $error->getMessage()], $status);
    }

    public static function status(string $code, Caller $caller): int
    {
        if (preg_match('/^PT(\d{3})$/', $code, $m)) {
            return (int) $m[1];
        }

        return match (true) {
            $code === '42501' => $caller->role === 'anon' ? 401 : 403,
            in_array($code, ['23503', '23505'], true) => 409,
            $code === '25006' => 405,
            in_array($code, ['42883', '42P01'], true) => 404,
            $code === '42P17' => 500,
            $code === '57014' => 500,
            in_array($code, ['P0001', '0A000'], true) => 400,
            in_array(substr($code, 0, 2), ['08', '53'], true) => 503,
            in_array(substr($code, 0, 2), ['0L', '0P', '28'], true) => 403,
            in_array(substr($code, 0, 2), ['09', '25', '2D', '38', '39', '3B', '40', '54', '55', '57', '58', 'F0', 'HV', 'P0', 'XX'], true) => 500,
            default => 400,
        };
    }

    /** The schemas this API shows */
    private function schemas(): array
    {
        $wanted = $this->project->setting('api.schemas', ['public', 'storage']);

        return array_values(array_unique(['public', ...array_diff($wanted, ['auth', 'socket', 'realtime', 'cron', 'net', 'vault', 'ai'])]));
    }

    private function answer(): Reply
    {
        foreach (explode(',', $this->request->header('prefer')) as $part) {
            $sides = explode('=', trim($part), 2);
            if ($sides[0] !== '') {
                $this->prefer[strtolower($sides[0])] = $sides[1] ?? '';
            }
        }
        $method = $this->request->method;
        $path = trim(rawurldecode($this->request->path), '/');
        $schemas = $this->schemas();
        $schema = $this->request->header(in_array($method, ['GET', 'HEAD'], true) ? 'accept-profile' : 'content-profile') ?: ($this->request->header('accept-profile') ?: $schemas[0]);
        if (! in_array($schema, $schemas, true)) {
            throw new Fail(406, 'PGRST106', 'Invalid schema: '.$schema, hint: 'Only the following schemas are exposed: '.implode(', ', $schemas));
        }
        if ($path === '') {
            if (! $this->caller->isService()) {
                throw new Fail(403, '42501', 'The list of tables and functions needs the service key');
            }

            return Reply::json((new Describe($this->project))->openApi($schema, $this->caller), 200, ['content-type' => 'application/openapi+json; charset=utf-8']);
        }
        if (preg_match('#^rpc/([^/]+)$#', $path, $m)) {
            return $this->call($schema, $m[1]);
        }
        if (str_contains($path, '/')) {
            throw new Fail(404, 'PGRST125', 'Invalid path specified in request URL');
        }
        $table = $this->project->catalog()->find($schema, $path);
        if ($table === null && $this->engine->refresh()) {
            $table = $this->project->catalog()->find($schema, $path);
        }
        // A table in parts is read as a whole, and its parts don't answer on their own
        if ($table === null || isset($table['part'])) {
            throw new Fail(404, 'PGRST205', "Could not find the table '{$schema}.{$path}' in the schema cache", hint: $this->guess($schema, $path));
        }

        if ($schema === 'storage' && ! in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)) {
            // A row written by hand could name the contents of somebody else's file
            throw new Fail(403, '42501', 'Files and buckets are changed through the Storage API');
        }

        return match ($method) {
            'GET', 'HEAD' => $this->read($table),
            'POST', 'PUT' => $this->insert($table),
            'PATCH' => $this->update($table),
            'DELETE' => $this->delete($table),
            'OPTIONS' => Reply::none(200, ['allow' => 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE']),
            default => throw new Fail(405, 'PGRST117', "Unsupported HTTP method: {$method}"),
        };
    }

    private function guess(string $schema, string $name): ?string
    {
        $best = null;
        $least = 4;
        foreach (array_filter($this->project->catalog()->of($schema), fn ($table) => ! isset($table['part'])) as $table) {
            $distance = levenshtein(substr($name, 0, 200), $table['name']);
            // Only names the caller may know about
            if ($distance < $least && $this->project->catalog()->isGranted("{$schema}.{$table['name']}", $this->caller->role, 'select')) {
                $least = $distance;
                $best = $table['name'];
            }
        }

        return $best === null ? null : "Perhaps you meant the table '{$schema}.{$best}'";
    }

    private function reader(): Reader
    {
        $limit = (int) $this->project->setting('api.max_rows', 1000);

        return new Reader($this->engine, $this->project->catalog(), $this->caller, $this->caller->isService() && $this->request->header('x-socket-all-rows') !== '' ? 0 : $limit);
    }

    /** Range: 0-24 in a header is the same as limit and offset */
    private function range(array &$node): void
    {
        if (preg_match('/^(?:items=)?(\d+)-(\d*)$/', $this->request->header('range'), $m) && $node['limit'] === null && $node['offset'] === 0) {
            if ($m[2] !== '' && (int) $m[2] < (int) $m[1]) {
                throw new Fail(416, 'PGRST103', 'Requested range not satisfiable', 'The lower boundary must be lower than or equal to the upper boundary in the Range header.');
            }
            $node['offset'] = (int) $m[1];
            $node['limit'] = $m[2] === '' ? null : (int) $m[2] - (int) $m[1] + 1;
        }
    }

    // ------------------------------------------------------------------ reading

    private function read(array $table): Reply
    {
        $reader = $this->reader();
        $node = $reader->plan($table, $this->request->pairs());
        $this->range($node);
        $rows = $reader->rows($node);
        $total = isset($this->prefer['count']) ? $reader->count($node) : null;

        return $this->show($node, $rows, $total);
    }

    /** Turns rows into the kind of answer the request accepts */
    private function show(array $node, array $rows, ?int $total, int $status = 200, array $headers = []): Reply
    {
        $accept = strtolower($this->request->header('accept'));
        $count = count($rows);
        $offset = $node['offset'];
        if ($status === 200) {
            if ($total !== null && $offset > 0 && $offset >= $total) {
                throw new Fail(416, 'PGRST103', 'Requested range not satisfiable', "An offset of {$offset} was requested, but there are only {$total} rows.");
            }
            $status = $total !== null && $count < $total ? 206 : 200;
            $headers['content-range'] = ($count === 0 ? '*' : $offset.'-'.($offset + $count - 1)).'/'.($total ?? '*');
        } elseif (isset($this->prefer['count'])) {
            $headers['content-range'] = '*/'.($total ?? $count);
        }
        $fields = array_column($rows, 'fields');
        if (str_contains($accept, 'nulls=stripped')) {
            $fields = array_map(fn ($row) => array_filter($row, fn ($json) => $json !== 'null'), $fields);
        }
        if (str_contains($accept, 'application/vnd.pgrst.object')) {
            if ($count !== 1) {
                throw new Fail(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', "The result contains {$count} rows");
            }
            $body = Reader::object($fields[0]);
            $type = 'application/vnd.pgrst.object+json; charset=utf-8';
        } elseif (str_contains($accept, 'text/csv')) {
            $body = self::csv($fields);
            $type = 'text/csv; charset=utf-8';
        } else {
            $body = '['.implode(",\n ", array_map(Reader::object(...), $fields)).']';
            $type = 'application/json; charset=utf-8';
        }

        return new Reply($status, $this->request->method === 'HEAD' ? '' : $body, $headers + ['content-type' => $type]);
    }

    private static function csv(array $rows): string
    {
        if ($rows === []) {
            return '';
        }
        $cell = function (string $text): string {
            return preg_match('/[",\r\n\\\\]/', $text) || $text !== trim($text) ? '"'.str_replace('"', '""', $text).'"' : $text;
        };
        $lines = [implode(',', array_map(fn ($name) => $cell((string) $name), array_keys($rows[0])))];
        foreach ($rows as $row) {
            $lines[] = implode(',', array_map(function (string $json) use ($cell) {
                if ($json === 'null') {
                    return '';
                }
                $value = json_decode($json, false, 512, JSON_BIGINT_AS_STRING);

                return match (true) {
                    is_string($value) && $json[0] === '"' => $value === '' ? '""' : $cell($value),
                    is_bool($value) => $value ? 't' : 'f',
                    is_array($value) && ! array_filter($value, fn ($item) => is_array($item) || is_object($item)) => $cell(Values::arrayText($value)),
                    default => $cell($json),
                };
            }, $row));
        }

        return implode("\n", $lines);
    }

    // ------------------------------------------------------------------ writing

    /** @return array{0:list<array<string,mixed>>,1:list<string>} the rows of the body, and the columns they name */
    private function bodyRows(array $table): array
    {
        [$type] = $this->request->contentType();
        if ($type === 'text/csv') {
            $rows = $this->csvRows();
        } elseif ($type === 'application/x-www-form-urlencoded') {
            $row = [];
            foreach ((new Request('POST', '', $this->request->body()))->pairs() as [$name, $value]) {
                $row[$name] = $value;
            }
            $rows = [$row];
        } else {
            try {
                $value = Json::decode($this->request->body() === '' ? '{}' : $this->request->body());
            } catch (\JsonException $error) {
                throw new Fail(400, 'PGRST102', 'Empty or invalid json', $error->getMessage());
            }
            $value = $value instanceof \stdClass ? new JsonObject([]) : $value;
            $rows = [];
            foreach ($value instanceof JsonObject ? [$value] : (is_array($value) ? $value : throw new Fail(400, 'PGRST102', 'All object keys must match')) as $row) {
                $rows[] = $row instanceof JsonObject ? $row->fields : ($row instanceof \stdClass ? [] : throw new Fail(400, 'PGRST102', 'The body must be an object or a list of objects'));
            }
        }
        $columns = $this->request->param('columns');
        if ($columns !== null) {
            $columns = array_map(fn ($name) => trim(trim($name), '"'), explode(',', $columns));
            $rows = array_map(fn ($row) => array_intersect_key($row, array_flip($columns)), $rows);
        } else {
            $columns = array_keys($rows[0] ?? []);
            foreach ($rows as $row) {
                if (count($row) !== count($columns) || array_diff_key($row, array_flip($columns)) !== []) {
                    throw new Fail(400, 'PGRST102', 'All object keys must match');
                }
            }
        }
        $columns = array_values(array_unique(array_map(strval(...), $columns)));
        foreach ($columns as $name) {
            if (! isset($table['columns'][$name])) {
                throw new Fail(400, 'PGRST204', "Could not find the '{$name}' column of '{$table['name']}' in the schema cache");
            }
        }

        return [$rows, $columns];
    }

    private function csvRows(): array
    {
        $stream = $this->request->stream();
        $head = fgetcsv($stream, null, ',', '"', '');
        $rows = [];
        while (is_array($head) && ($line = fgetcsv($stream, null, ',', '"', '')) !== false) {
            if ($line === [null]) {
                continue;
            }
            if (count($line) !== count($head)) {
                throw new Fail(400, 'PGRST102', 'All lines must have same number of fields');
            }
            $rows[] = array_combine($head, array_map(fn ($cell) => $cell === 'NULL' || $cell === '' ? null : $cell, $line));
        }

        return $rows;
    }

    private function wantsRows(): bool
    {
        return ($this->prefer['return'] ?? 'minimal') === 'representation';
    }

    /** Rolls the work back when the request asks for a rehearsal */
    private function write(callable $work): Reply
    {
        $reply = null;
        try {
            return $this->engine->transaction(function () use ($work, &$reply) {
                $reply = $work();
                if (($this->prefer['tx'] ?? '') === 'rollback') {
                    throw new Rehearsal;
                }

                return $reply;
            });
        } catch (Rehearsal) {
            return $reply;
        }
    }

    private function insert(array $table): Reply
    {
        [$rows, $columns] = $this->bodyRows($table);
        $reader = $this->reader();
        $node = $reader->plan($table, array_values(array_filter($this->request->pairs(), fn ($pair) => $pair[0] === 'select')));
        $conflict = null;
        $resolution = $this->prefer['resolution'] ?? ($this->request->method === 'PUT' ? 'merge-duplicates' : null);
        if ($resolution !== null) {
            $target = $this->request->param('on_conflict');
            $target = $target === null ? $table['pk'] : array_map(fn ($name) => trim(trim($name), '"'), explode(',', $target));
            foreach ($target as $name) {
                isset($table['columns'][$name]) || throw new SqlError("column \"{$name}\" does not exist", '42703');
            }
            if ($target !== []) {
                $conflict = ['columns' => $target, 'update' => $resolution === 'merge-duplicates'];
            }
        }

        return $this->write(function () use ($table, $rows, $columns, $conflict, $reader, $node) {
            $keys = $rows === [] ? [] : $this->engine->insert($this->caller, $table, $rows, $columns, $conflict, ($this->prefer['missing'] ?? '') === 'default' || $columns === [], in_array($this->prefer['return'] ?? '', ['representation', 'headers-only'], true));
            $headers = [];
            if (($this->prefer['return'] ?? '') === 'headers-only' && count($keys) === 1) {
                $headers['location'] = "/{$table['name']}?".implode('&', array_map(fn ($name, $value) => rawurlencode($name).'=eq.'.rawurlencode((string) $value), array_keys($keys[0]), $keys[0]));
            }
            if (isset($this->prefer['resolution'])) {
                $headers['preference-applied'] = 'resolution='.$this->prefer['resolution'];
            }
            if (! $this->wantsRows()) {
                return $this->nothing(201, count($keys), $headers);
            }

            return $this->show($node, $this->again($reader, $node, $table, $keys), null, 201, $headers);
        });
    }

    private function nothing(int $status, int $count, array $headers = []): Reply
    {
        if (isset($this->prefer['count'])) {
            $headers['content-range'] = '*/'.$count;
        }

        return Reply::none($status, $headers);
    }

    /** The rows that were just written, as the caller may see them, in the order they were given */
    private function again(Reader $reader, array $node, array $table, array $keys): array
    {
        if ($keys === []) {
            return [];
        }
        $node['where'] = [];
        $rows = [];
        $whole = new Reader($this->engine, $this->project->catalog(), $this->caller, 0);
        foreach (array_chunk($keys, 500) as $chunk) {
            array_push($rows, ...$whole->rows($node, $this->engine->byKeys($table, $chunk, '{t}')));
        }
        if (count($rows) < count($keys) && $node['embeds'] === []) {
            throw new SqlError("new row violates row-level security policy for table \"{$table['name']}\"", '42501');
        }

        return $rows;
    }

    private function change(array $table): array
    {
        $reader = $this->reader();
        $node = $reader->plan($table, $this->request->pairs());
        $where = $reader->filters($node);
        if ($reader->hasLimit($node)) {
            // The rows that count are picked first, in the order that was asked for
            $keys = Catalog::key($table);
            $pick = $node;
            $pick['fields'] = array_map(fn ($name) => ['key' => $name, 'sql' => '{t}.'.Db::quote($name), 'agg' => false], $keys);
            $rows = array_map(fn ($row) => array_map(fn ($json) => json_decode($json, false, 512, JSON_BIGINT_AS_STRING), $row['fields']), (new Reader($this->engine, $this->project->catalog(), $this->caller, 0))->rows($pick));
            $where = $rows === [] ? 'false' : $this->engine->byKeys($table, $rows, 't');
        }

        return [$reader, $node, $where];
    }

    private function limitChange(int $count): void
    {
        $most = $this->prefer['max-affected'] ?? null;
        if ($most !== null && ($this->prefer['handling'] ?? '') === 'strict' && $count > (int) $most) {
            throw new Fail(400, 'PGRST124', 'Query result exceeds max-affected preference constraint', "The query affects {$count} rows");
        }
    }

    private function update(array $table): Reply
    {
        [$rows, $columns] = $this->bodyRows($table);
        [$reader, $node, $where] = $this->change($table);
        $values = array_intersect_key($rows[0] ?? [], array_flip($columns));

        return $this->write(function () use ($table, $node, $reader, $where, $values) {
            $keys = $values === [] ? [] : $this->engine->update($this->caller, $table, $where, $values, $this->wantsRows());
            $this->limitChange(count($keys));
            if (! $this->wantsRows()) {
                return $this->nothing(204, count($keys));
            }
            $node['limit'] = null;
            $node['offset'] = 0;
            $reply = $this->show($node, $this->again($reader, $node, $table, $keys), count($keys));
            $reply->status = 200;

            return $reply;
        });
    }

    private function delete(array $table): Reply
    {
        [$reader, $node, $where] = $this->change($table);

        return $this->write(function () use ($table, $node, $reader, $where) {
            $rows = [];
            $count = $this->engine->delete($this->caller, $table, $where, $this->wantsRows() ? function (array $keys) use (&$rows, $reader, $node, $table) {
                $node['limit'] = null;
                $node['offset'] = 0;
                $rows = $keys === [] ? [] : $this->again($reader, $node, $table, $keys);
            } : null);
            $this->limitChange($count);
            if (! $this->wantsRows()) {
                return $this->nothing(204, $count);
            }
            $reply = $this->show(['offset' => 0] + $node, $rows, $count);
            $reply->status = 200;

            return $reply;
        });
    }

    // ------------------------------------------------------------------ functions

    private function call(string $schema, string $name): Reply
    {
        $method = $this->request->method;
        if (! in_array($method, ['GET', 'HEAD', 'POST'], true)) {
            throw new Fail(405, 'PGRST101', 'Only GET, HEAD, or POST requests are supported by RPC');
        }
        $overloads = $this->project->catalog()->functions["{$schema}.{$name}"] ?? null;
        if ($overloads === null && $this->engine->refresh()) {
            $overloads = $this->project->catalog()->functions["{$schema}.{$name}"] ?? null;
        }
        $overloads = array_values(array_filter($overloads ?? [], fn ($function) => $function['returns'] !== 'trigger'));
        $pairs = $this->request->pairs();
        $args = [];
        if ($method === 'POST') {
            [$type] = $this->request->contentType();
            if ($type === 'application/x-www-form-urlencoded') {
                foreach ((new Request('POST', '', $this->request->body()))->pairs() as [$key, $value]) {
                    $args[$key] = $value;
                }
            } else {
                try {
                    $body = trim($this->request->body()) === '' ? new JsonObject([]) : Json::decode($this->request->body());
                } catch (\JsonException $error) {
                    throw new Fail(400, 'PGRST102', 'Empty or invalid json', $error->getMessage());
                }
                $args = $body instanceof JsonObject ? $body->fields : [];
                // A function with one unnamed JSON argument gets the whole body
                foreach ($overloads as $function) {
                    $inputs = self::inputs($function);
                    if (count($inputs) === 1 && $inputs[0]['name'] === null && in_array($inputs[0]['type'], ['json', 'jsonb'], true)) {
                        return $this->run($function, [0 => $body], $pairs, []);
                    }
                }
            }
            $function = $this->choose($overloads, array_keys($args));
        } else {
            $names = [];
            foreach ($overloads as $function) {
                array_push($names, ...array_column(self::inputs($function), 'name'));
            }
            foreach ($pairs as [$key, $value]) {
                if (in_array($key, $names, true)) {
                    $args[$key] = $value;
                }
            }
            $function = $this->choose($overloads, array_keys($args));
        }
        if ($function === null) {
            $list = implode(', ', array_keys($args));
            throw new Fail(404, 'PGRST202', "Could not find the function {$schema}.{$name}".($list === '' ? ' without parameters' : "({$list})").' in the schema cache',
                "Searched for the function {$schema}.{$name}".($list === '' ? ' without parameters' : ' with parameter'.(count($args) > 1 ? 's' : '')." {$list}").', but no matches were found in the schema cache.');
        }

        return $this->run($function, $args, $pairs, $method === 'POST' ? [] : array_keys($args));
    }

    private static function inputs(array $function): array
    {
        return array_values(array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out'));
    }

    private function choose(array $overloads, array $given): ?array
    {
        $fits = [];
        foreach ($overloads as $function) {
            $names = $needed = [];
            foreach (self::inputs($function) as $input) {
                $names[] = $input['name'];
                if ($input['default'] === null) {
                    $needed[] = $input['name'];
                }
            }
            if (array_diff($given, $names) === [] && array_diff($needed, $given) === []) {
                $fits[] = $function;
            }
        }
        if (count($fits) > 1) {
            throw new Fail(300, 'PGRST203', 'Could not choose the best candidate function between: '.implode(', ', array_map(fn ($function) => "{$function['name']}(".implode(', ', array_map(fn ($arg) => "{$arg['name']} => {$arg['type']}", self::inputs($function))).')', $fits)),
                hint: 'Try renaming the parameters or the function itself in the database so function overloading can be resolved');
        }

        return $fits[0] ?? null;
    }

    /** A function with its arguments, as it stands in a query. @param array<int|string,mixed> $args decoded JSON @param bool $text whether JSON among them is still text */
    public static function written(Catalog $catalog, array $function, array $args, bool $text): string
    {
        $parts = [];
        foreach (self::inputs($function) as $index => $input) {
            $key = $input['name'] ?? $index;
            if (! array_key_exists($key, $args)) {
                continue;
            }
            $value = $args[$key];
            $type = $input['type'];
            if ($value === null) {
                $sql = 'null';
            } elseif (is_string($value) && ($text || Types::kind($type) !== 'json')) {
                $sql = Literal::text($value);
            } elseif (is_array($value) && str_ends_with($type, '[]')) {
                $sql = Literal::text(Values::arrayText($value));
            } else {
                $sql = Literal::text(is_bool($value) ? ($value ? 'true' : 'false') : Json::encode($value));
            }
            $parts[] = ($input['name'] === null ? '' : Db::quote($input['name']).' => ')."({$sql})::".self::typeName($catalog, $type);
        }

        return Db::quote($function['schema']).'.'.Db::quote($function['name']).'('.implode(', ', $parts).')';
    }

    private function run(array $function, array $args, array $pairs, array $ignore): Reply
    {
        $source = self::written($this->project->catalog(), $function, $args, $ignore !== []);
        $columns = $this->rowType($function);
        $table = ['schema' => $function['schema'], 'name' => $function['name'], 'columns' => [], 'pk' => [], 'fks' => [], 'unique' => []];
        if ($columns !== null) {
            $table = array_replace($table, $columns);
        }
        $table['source'] = $source;

        return $this->engine->transaction(function () use ($function, $columns, $table, $pairs, $ignore, $source) {
            if ($columns === null) {
                $rows = $function['setof']
                    ? $this->engine->cells($this->caller, "select f.v from {$source} as f (v)", ['v'])
                    : $this->engine->cells($this->caller, "select {$source} as v", ['v']);
                if ($function['returns'] === 'void') {
                    return Reply::none(204);
                }
                $values = array_column($rows, 'v');
                $body = $function['setof'] ? '['.implode(',', $values).']' : ($values[0] ?? 'null');
                if (str_contains($this->request->header('accept'), 'text/plain') || str_contains($this->request->header('accept'), 'application/octet-stream')) {
                    $plain = json_decode($body);

                    return new Reply(200, is_string($plain) ? $plain : $body, ['content-type' => 'text/plain; charset=utf-8']);
                }

                return new Reply(200, $this->request->method === 'HEAD' ? '' : $body, ['content-type' => 'application/json; charset=utf-8']);
            }
            $reader = $this->reader();
            $node = $reader->plan($table, $pairs, $ignore);
            $this->range($node);
            $rows = $reader->rows($node);
            $total = null;
            if (isset($this->prefer['count'])) {
                $total = $node['limit'] === null && $node['offset'] === 0 && $function['volatile'] !== 'stable' ? count($rows) : $reader->count($node);
            }
            if (! $function['setof'] && $function['table'] === null) {
                return new Reply(200, $rows === [] ? 'null' : Reader::object($rows[0]['fields']), ['content-type' => 'application/json; charset=utf-8']);
            }

            return $this->show($node, $rows, $total);
        }, $this->request->method !== 'POST');
    }

    private static function typeName(Catalog $catalog, string $type): string
    {
        // An enum's name may need quotes, a built-in type's may not have them
        $element = Types::element($type) ?? $type;
        if ($catalog->enumOf($element) !== null && ! preg_match('/^[a-z_][a-z0-9_.]*$/', $element)) {
            return implode('.', array_map(Db::quote(...), explode('.', $element))).($element === $type ? '' : '[]');
        }

        return $type;
    }

    /** What a function that gives rows looks like as a table, or null when it gives plain values */
    private function rowType(array $function): ?array
    {
        $column = fn (string $name, string $type) => ['name' => $name, 'type' => $type, 'nullable' => true, 'default' => null, 'identity' => null, 'generated' => null];
        if ($function['table'] !== null) {
            return ['columns' => array_combine(array_column($function['table'], 'name'), array_map(fn ($item) => $column($item['name'], $item['type']), $function['table']))];
        }
        $out = array_filter($function['args'], fn ($arg) => in_array($arg['mode'], ['out', 'inout'], true));
        if (count($out) > 1) {
            return ['columns' => array_combine(array_column($out, 'name'), array_map(fn ($item) => $column($item['name'], $item['type']), $out))];
        }
        $table = $this->project->catalog()->rowOf($function['returns']);

        return $table === null ? null : ['name' => $table['name'], 'schema' => $table['schema'], 'columns' => $table['columns'], 'fks' => $table['fks'], 'pk' => $table['pk'], 'unique' => $table['unique']];
    }
}
