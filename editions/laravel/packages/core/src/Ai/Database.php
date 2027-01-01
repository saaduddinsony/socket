<?php

namespace Socket\Core\Ai;

use Socket\Core\Caller;
use Socket\Core\Dashboard\Query;
use Socket\Core\Db\DbError;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\SqlError;

/**
 * What an agent may do with the database: read from the tables it was given, and add, change or remove
 * rows in them. The words come from a model, which may be repeating what a stranger wrote to it. So the
 * functions are those on a list, and the database itself says which tables a query reads.
 */
final class Database
{
    /** Nothing in here changes or reads a setting, or runs SQL that it is handed */
    private const FUNCTIONS = 'count sum avg min max string_agg array_agg bool_and bool_or every json_agg jsonb_agg json_object_agg jsonb_object_agg stddev stddev_pop stddev_samp variance var_pop var_samp percentile_cont percentile_disc mode corr covar_pop covar_samp regr_slope regr_intercept bit_and bit_or '
        .'row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value '
        .'lower upper initcap length char_length character_length octet_length substr substring left right btrim ltrim rtrim trim replace concat concat_ws position strpos split_part regexp_replace regexp_matches regexp_match regexp_split_to_array regexp_split_to_table regexp_count regexp_instr regexp_like regexp_substr lpad rpad reverse repeat format md5 sha256 starts_with translate chr ascii to_hex encode decode overlay normalize '
        .'to_char to_number to_date to_timestamp abs ceil ceiling floor round trunc mod power pow sqrt cbrt exp ln log log10 sign pi random degrees radians div gcd lcm width_bucket sin cos tan asin acos atan atan2 '
        .'now date_trunc date_part extract age make_date make_time make_timestamp make_timestamptz make_interval justify_days justify_hours justify_interval timezone date_bin isfinite clock_timestamp statement_timestamp transaction_timestamp '
        .'json_build_object jsonb_build_object json_build_array jsonb_build_array json_object jsonb_object json_array_length jsonb_array_length json_each jsonb_each json_each_text jsonb_each_text json_array_elements jsonb_array_elements json_array_elements_text jsonb_array_elements_text json_extract_path jsonb_extract_path json_extract_path_text jsonb_extract_path_text json_typeof jsonb_typeof to_json to_jsonb json_object_keys jsonb_object_keys jsonb_pretty jsonb_set jsonb_insert jsonb_strip_nulls json_strip_nulls jsonb_path_query jsonb_path_query_array jsonb_path_query_first jsonb_path_exists jsonb_path_match row_to_json array_to_json '
        .'array_length array_lower array_upper cardinality unnest array_to_string string_to_array array_position array_positions array_remove array_replace array_append array_prepend array_cat array_dims generate_series generate_subscripts '
        .'to_tsvector to_tsquery plainto_tsquery phraseto_tsquery websearch_to_tsquery ts_rank ts_rank_cd ts_headline setweight gen_random_uuid num_nulls num_nonnulls coalesce nullif greatest least';

    /** Words and types that a bracket may follow */
    private const WORDS = 'select distinct all on from where and or not in exists any some between as join using lateral values with having by over filter within group partition order rows range groups set sets rollup cube union intersect except limit offset fetch case when then else is like ilike similar to cast row array recursive materialized cross left right '
        .'numeric decimal dec varchar char character varying bpchar bit time timestamp interval float vector halfvec int2 int4 int8 float4 float8 text date timestamptz bool';

    /** @param array<string,list<string>> $tables schema => tables that the owner chose */
    public function __construct(private Project $project, private array $tables) {}

    /** @return array<string,list<string>> what an owner may choose from it at all */
    public static function chosen(mixed $schemas): array
    {
        $chosen = [];
        foreach (is_array($schemas) ? $schemas : [] as $schema => $names) {
            $names = array_values(array_filter(is_array($names) ? $names : [], fn ($name) => is_string($name)));
            if ($names !== [] && ! self::closed((string) $schema)) {
                $chosen[(string) $schema] = $names;
            }
        }

        return $chosen;
    }

    public static function closed(string $schema): bool
    {
        return in_array($schema, Catalog::RESERVED, true) || str_starts_with($schema, 'pg_');
    }

    /** @return array<string,array> the chosen tables that are there, by "schema.name" */
    private function there(): array
    {
        $found = [];
        foreach ($this->tables as $schema => $names) {
            foreach ($names as $name) {
                if (($table = $this->project->catalog()->find($schema, $name)) !== null) {
                    $found["{$schema}.{$name}"] = $table;
                }
            }
        }

        return $found;
    }

    /** The tables in words, for the model. Empty when none of them is there. */
    public function described(): string
    {
        $lines = [];
        foreach ($this->there() as $key => $table) {
            $lines[] = 'Table: '.$key.(empty($table['comment']) ? '' : ' - '.mb_strcut((string) $table['comment'], 0, 300));
            $need = $own = [];
            foreach ($table['columns'] as $name => $column) {
                $marks = in_array($name, $table['pk'] ?? [], true) ? ['PK'] : [];
                $default = $column['default'] ?? null;
                $counts = $column['identity'] !== null || str_starts_with((string) $default, 'nextval(');
                if ($counts || $column['generated'] !== null || $default !== null) {
                    $marks[] = $column['generated'] !== null ? 'GENERATED' : 'DEFAULT '.($counts ? 'auto-increment' : mb_strcut((string) $default, 0, 100));
                    $own[] = $name;
                } elseif (! $column['nullable']) {
                    $marks[] = 'NOT NULL';
                    $need[] = $name;
                }
                foreach ($table['fks'] ?? [] as $foreign) {
                    $at = array_search($name, $foreign['columns'], true);
                    $at === false || $marks[] = "FK -> {$foreign['ref'][0]}.{$foreign['ref'][1]}.".($foreign['refcols'][$at] ?? 'id');
                }
                if (isset($this->project->catalog()->enums[$column['type']])) {
                    $marks[] = 'one of '.implode(', ', array_slice($this->project->catalog()->enums[$column['type']], 0, 30));
                }
                $lines[] = "  {$name} {$column['type']}".($marks === [] ? '' : '  '.implode(', ', $marks));
            }
            if (($table['kind'] ?? 'table') !== 'view' && ($need !== [] || $own !== [])) {
                $lines[] = '  To insert: '.implode('. ', array_filter([$need === [] ? '' : 'provide '.implode(', ', $need), $own === [] ? '' : 'you may omit '.implode(', ', $own)])).'.';
            }
        }

        return implode("\n", $lines);
    }

    // ------------------------------------------------------------------ reading

    public function query(array $arguments): string
    {
        $sql = rtrim(trim(is_string($arguments['query'] ?? null) ? $arguments['query'] : ''), "; \t\r\n");
        if ($sql === '') {
            return self::error('query is required');
        }
        try {
            self::gate($sql, ['select', 'with', 'values'], true);
            $only = array_merge(...array_map(fn ($schema, $names) => array_map(fn ($name) => "{$schema}.{$name}", $names), array_keys($this->tables), $this->tables));
            $done = $this->project->engine()->look($sql, $only);
            $rows = array_map(fn ($row) => Query::show($row, $done['cols'], $this->project->db->mysql), $done['rows']);
        } catch (SqlError|DbError|Fail $error) {
            return self::error($this->plain($error));
        }

        return mb_strcut(self::json($rows), 0, 50_000);
    }

    /**
     * One statement, with the functions on the list and nothing of the server's own
     *
     * @param  list<string>  $begins  the words that it may begin with
     */
    private static function gate(string $sql, array $begins, bool $reads): void
    {
        $tokens = Lexer::tokens($sql);
        $first = $tokens[0] ?? ['end', ''];
        $only = $reads ? 'Only a single SELECT statement is allowed' : 'Only one statement at a time is allowed';
        if (! ($first[0] === 'id' && in_array($first[1], $begins, true)) && ! ($reads && $first[0] === 'op' && $first[1] === '(')) {
            throw new SqlError($reads ? $only : 'This statement is not available here', '42501');
        }
        $what = $reads ? null : self::what($tokens);
        $functions = array_flip(explode(' ', self::FUNCTIONS));
        $words = array_flip(explode(' ', self::WORDS));
        foreach ($tokens as $at => [$type, $word, $start]) {
            if ($type === 'op' && $word === ';') {
                throw new SqlError($only, '42501');
            }
            if ($type === 'param') {
                throw new SqlError('Write the values into the query', '42P02');
            }
            if ($type !== 'id' && $type !== 'qid') {
                continue;
            }
            $low = strtolower($word);
            if (preg_match('/^(pg_|information_schema$|reg(class|proc|procedure|oper|operator|type|role|namespace|config|dictionary|collation)$|operator$|lo_)/', $low)) {
                throw new SqlError("{$word} is not available here", '42501');
            }
            if ($type === 'id' && $low === 'u' && ($sql[$start + 1] ?? '') === '&' && in_array($sql[$start + 2] ?? '', ['"', "'"], true)) {
                throw new SqlError('Names and texts with U& are not available here', '42501');
            }
            if ($reads && $type === 'id' && in_array($low, ['insert', 'update', 'delete', 'merge', 'into'], true) && ($at === 0 || ($tokens[$at - 1][1] ?? '') !== '.') && preg_match('/^(id|qid)$/', $tokens[$at + 1][0] ?? '') && ($tokens[$at - 1][1] ?? '') !== 'as') {
                throw new SqlError('The query may only read', '42501');
            }
            $next = $tokens[$at + 1] ?? ['end', ''];
            if ($next[0] !== 'op' || $next[1] !== '(') {
                continue;
            }
            if (! $reads && self::told($tokens, $at, $what)) {
                continue;
            }
            $before = $tokens[$at - 1] ?? ['end', ''];
            if ($before[0] === 'op' && $before[1] === '.') {
                throw new SqlError("Function {$word} is not allowed", '42501');
            }
            // "as t(a, b)" and "with t(a, b)" give names to columns
            if ((isset($words[$low]) && $type === 'id') || ($type === 'id' && isset($functions[$low])) || ($before[0] === 'id' && in_array($before[1], ['as', 'with', 'recursive'], true)) || self::names($tokens, $at + 1)) {
                continue;
            }
            throw new SqlError("Function {$word} is not allowed: only a fixed set of built-in functions may be called", '42501');
        }
    }

    /** Whether the bracket holds the column names of a WITH: "(a, b) as (select" */
    private static function names(array $tokens, int $at): bool
    {
        for ($at++; in_array($tokens[$at][0] ?? '', ['id', 'qid'], true) && ($tokens[$at + 1][1] ?? '') === ','; $at += 2);
        $rest = array_map(fn ($token) => $token[0] === 'id' || $token[0] === 'op' ? $token[1] : '', array_slice($tokens, $at + 1, 6));

        return ($rest[0] ?? '') === ')' && ($rest[1] ?? '') === 'as' && (($rest[2] ?? '') === '(' ? in_array($rest[3] ?? '', ['select', 'values', 'with', '('], true) : in_array($rest[2] ?? '', ['not', 'materialized'], true));
    }

    // ------------------------------------------------------------------ any statement about the public schema

    /** What stands in front of the name of a table with columns behind it, by what a statement makes or fills. Elsewhere such a name is a function. */
    private const TOLD = ['insert' => ['into'], 'table' => ['table', 'exists', 'references'], 'index' => ['on', 'only', 'using'], 'view' => ['view', 'exists']];

    /** Words that a bracket follows where something is made */
    private const MAKES = ['table' => ['key', 'unique', 'check', 'include', 'identity', 'default', 'column'], 'index' => ['include'], 'insert' => ['conflict', 'set'], 'update' => ['set']];

    /** @return ?string insert, update or delete, or table, index or view */
    private static function what(array $tokens): ?string
    {
        $words = array_map(fn ($token) => $token[0] === 'id' ? $token[1] : null, array_slice($tokens, 0, 8));
        if (! in_array($words[0] ?? null, ['create', 'alter', 'drop'], true)) {
            return $words[0] ?? null;
        }
        for ($at = 1; in_array($words[$at] ?? null, ['unique', 'or', 'replace', 'temp', 'temporary', 'unlogged'], true); $at++);

        return in_array($words[$at] ?? null, ['table', 'index', 'view'], true) ? $words[$at] : throw new SqlError('Only tables, indexes and views can be made, changed or dropped here', '42501');
    }

    private static function told(array $tokens, int $at, ?string $what): bool
    {
        if ($tokens[$at][0] === 'id' && in_array($tokens[$at][1], self::MAKES[$what] ?? [], true)) {
            return true;
        }
        if (($tokens[$at - 1][1] ?? '') === '.' && ($tokens[$at - 1][0] ?? '') === 'op') {
            $at -= 2;
        }
        // "create table t as select" and "create view v as select" are over at the "as", and an index at its "where"
        $over = array_filter(array_slice($tokens, 0, $at), fn ($token) => $token[0] === 'id' && in_array($token[1], ['as', 'where', 'select', 'values'], true));

        return $over === [] && ($tokens[$at - 1][0] ?? '') === 'id' && in_array($tokens[$at - 1][1], self::TOLD[$what] ?? [], true);
    }

    /**
     * SQL that a model wrote for the owner: rows and tables of the public schema. Only what the gate knows gets through, since the
     * model may be repeating what a stranger wrote into a row or a document.
     */
    public function anything(string $sql): string
    {
        $sql = rtrim(trim($sql), "; \t\r\n");
        if ($sql === '') {
            return self::error('sql is required');
        }
        try {
            if (preg_match('/^\s*(select|with|values|\()/i', $sql)) {
                return $this->query(['query' => $sql]);
            }
            if (preg_match('/\$\w*\$/', $sql)) {
                throw new SqlError('Texts between $$ are not available here', '42501');
            }
            self::gate($sql, ['insert', 'update', 'delete', 'create', 'alter', 'drop'], false);
            $tokens = Lexer::tokens($sql);
            $words = array_map(fn ($token) => $token[0] === 'id' ? $token[1] : null, $tokens);
            foreach ($tokens as $at => [$type, $word]) {
                [$before, $next] = [$words[$at - 1] ?? null, $words[$at + 1] ?? null];
                // A table may point at the accounts, which says nothing about them
                if (in_array($type, ['id', 'qid'], true) && ($tokens[$at + 1][0] ?? '') === 'op' && $tokens[$at + 1][1] === '.' && ($tokens[$at - 1][1] ?? '') !== '.' && $before !== 'references' && self::closed(strtolower($word))) {
                    throw new SqlError("The schema {$word} is out of reach here", '42501');
                }
                if ($words[0] === 'alter' && (($words[$at] === 'owner' && $next === 'to') || ($words[$at] === 'schema' && $before === 'set') || ($words[$at] === 'level' && $before === 'row' && (! in_array($words[$at - 2] ?? null, ['enable', 'force'], true) || ($words[$at - 3] ?? null) === 'no')))) {
                    throw new SqlError('Who owns a table, where it is and whether its policies hold is for a person to change, in the SQL Editor', '42501');
                }
            }
            $done = $this->project->engine()->script($sql);
        } catch (SqlError|DbError|Fail $error) {
            return self::error($this->plain($error));
        }
        $last = $done['results'] === [] ? [] : end($done['results']);
        $rows = array_map(fn ($row) => Query::show($row, $last['cols'], $this->project->db->mysql), array_slice($last['rows'] ?? [], 0, 1000));

        return mb_strcut(self::json(['status' => 'ok'] + ($rows === [] ? [] : ['rows' => $rows]) + ($done['notes'] === [] ? [] : ['notes' => array_slice($done['notes'], 0, 5)])), 0, 50_000);
    }

    // ------------------------------------------------------------------ writing

    public function write(array $arguments): string
    {
        $no = fn (string $message) => self::json(['success' => false, 'message' => $message]);
        $operation = $arguments['operation'] ?? '';
        if (! in_array($operation, ['insert', 'update', 'delete'], true)) {
            return $no('Invalid operation. It must be insert, update, or delete.');
        }
        [$table, $error] = $this->target($arguments['table'] ?? '');
        if ($table === null) {
            return $no($error);
        }
        if ($table['kind'] === 'view') {
            return $no("{$table['schema']}.{$table['name']} is a view. Rows can be written only to tables.");
        }
        $data = $arguments['data'] ?? [];
        $where = $arguments['where'] ?? [];
        if (! is_array($data) || ! is_array($where) || ($where !== [] && array_is_list($where))) {
            return $no("'data' and 'where' must be objects");
        }
        $rows = $data === [] ? [] : (array_is_list($data) ? $data : [$data]);
        foreach ($rows as $row) {
            if (! is_array($row) || ($row !== [] && array_is_list($row))) {
                return $no("'data' must be an object (single row) or array of objects (batch insert).");
            }
        }
        foreach ([...$rows, $where] as $given) {
            foreach (array_keys($given) as $name) {
                if (! isset($table['columns'][$name])) {
                    return $no("Column {$name} does not exist in {$table['schema']}.{$table['name']}. It has ".implode(', ', array_keys($table['columns'])).'.');
                }
            }
        }
        if ($operation !== 'insert' && $where === []) {
            return $no(strtoupper($operation).' requires a non-empty where (changing every row at once is not allowed).');
        }
        if ($operation !== 'delete' && ($rows === [] || $rows[0] === [])) {
            return $no(strtoupper($operation).' requires non-empty data.');
        }
        if ($operation === 'update' && count($rows) > 1) {
            return $no('UPDATE takes one object of new values.');
        }
        $engine = $this->project->engine();
        $caller = Caller::service();
        try {
            if ($operation === 'insert') {
                $columns = array_keys($rows[0]);
                foreach ($rows as $number => $row) {
                    if (array_diff_key($row, $rows[0]) !== [] || array_diff_key($rows[0], $row) !== []) {
                        return $no('All rows must have the same columns. Row '.($number + 1).' differs from the first.');
                    }
                }
                $columns = array_values(array_filter($columns, fn ($name) => $table['columns'][$name]['identity'] === null && $table['columns'][$name]['generated'] === null && ! str_starts_with((string) $table['columns'][$name]['default'], 'nextval(')));
                if ($columns === []) {
                    return $no('INSERT data contains only auto-generated columns, so there is nothing to insert.');
                }
                $rows = array_map(fn ($row) => array_intersect_key($row, array_flip($columns)), $rows);
                $count = count($this->project->db->transaction(fn () => $engine->insert($caller, $table, $rows, $columns, null, false)));
            } else {
                $test = implode(' and ', array_map(fn ($name, $value) => self::equal($name, $value), array_keys($where), $where));
                $count = $this->project->db->transaction(fn () => $operation === 'update' ? count($engine->update($caller, $table, $test, $rows[0])) : $engine->delete($caller, $table, $test));
            }
        } catch (SqlError|DbError|Fail $error) {
            return $no($this->plain($error));
        }

        return self::json(['success' => true, 'rows_affected' => $count, 'message' => "{$operation} completed."]);
    }

    private static function equal(string $name, mixed $value): string
    {
        $column = 't."'.str_replace('"', '""', $name).'"';

        return match (true) {
            $value === null => "{$column} is null",
            is_bool($value) => $column.' = '.($value ? 'true' : 'false'),
            is_array($value) => $column.' = '.Literal::text(self::json($value)).'::jsonb',
            default => $column.' = '.Literal::text(is_string($value) ? $value : (string) json_encode($value)),
        };
    }

    /** @return array{0:?array,1:string} */
    private function target(mixed $name): array
    {
        $there = $this->there();
        $name = is_string($name) ? str_replace('"', '', trim($name)) : '';
        $fits = isset($there[$name]) ? [$name] : array_values(array_filter(array_keys($there), fn ($key) => $there[$key]['name'] === $name));
        if (count($fits) > 1) {
            return [null, "Table {$name} is there in more than one schema. Write ".implode(' or ', $fits).'.'];
        }

        return $fits === [] ? [null, "Table '{$name}' not found. Available: ".implode(', ', array_keys($there))] : [$there[$fits[0]], ''];
    }

    // ------------------------------------------------------------------ words

    /** What the model may know of an error: what is wrong with its own query, and nothing about the server */
    private function plain(\Throwable $error): string
    {
        $state = $error instanceof Fail ? $error->errorCode : $error->sqlstate;
        if ($error instanceof DbError && in_array(substr((string) $state, 0, 2), ['08', '28', '53', '58', 'F0', 'XX', 'HY'], true)) {
            $this->project->host?->log('ai', 'error', 'The database tool of an agent failed: '.$error->getMessage(), ['code' => $state]);

            return 'The database tool failed; the error is in the project\'s logs';
        }

        return $error->getMessage();
    }

    private static function error(string $message): string
    {
        return self::json(['error' => $message]);
    }

    private static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR);
    }
}
