<?php

namespace Socket\Core\Engine;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Schema\Applier;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Dump;
use Socket\Core\Schema\Postgres;
use Socket\Core\Schema\Rights;
use Socket\Core\Sql\Lexer;
use Socket\Core\Sql\Parser;
use Socket\Core\Sql\SqlError;

/**
 * Runs a script of the owner's on Postgres. Postgres does nearly all of it itself. What needs the
 * roles of a Supabase project, which a shared host has not, is done here: policies, rights, and
 * running as somebody else.
 */
final class PostgresScript
{
    use Rights;

    private Catalog $catalog;

    private Db $db;

    /** Whether the script may change Socket's own tables */
    private bool $system = false;

    /** @var list<array> */
    private array $results = [];

    /** @var array<string,string> what the script set: the role and the claims to run as */
    private array $session = [];

    /** @var array<string,?string> what stood there before, for a change that ends with the transaction */
    private array $local = [];

    /** Statements about rights, which are looked at again once the tables they name are there */
    private bool $changed = false;

    /** Whether the catalog is how the database is now. A row of grants reads it once and not once for each */
    private bool $fresh = false;

    public function __construct(private Project $project, private PostgresEngine $engine)
    {
        $this->db = $project->db;
    }

    /** @return array{results:list<array>,notes:list<string>} */
    public function run(string $sql, bool $dry = false, ?\Closure $then = null, bool $system = false): array
    {
        $statements = Lexer::statements($sql);
        if (count($statements) === 1 && preg_match('/^vacuum\b/i', $statements[0])) {
            return ['results' => [], 'notes' => []];
        }
        $this->system = $system;
        $reads = $this->db->reading;
        $rows = $then === null && array_filter($statements, fn ($text) => ! preg_match('/^\(*\s*(select|insert|update|delete|with|values|explain|table|merge|truncate|show|set|reset|begin|commit|end|start)\b/i', $text)) === [];
        $locked = ! $rows && ! $dry && ! $reads && ! $this->db->inTransaction();
        if ($locked && ! $this->db->lock('schema:'.$this->project->ref(), 20)) {
            throw new Fail(409, 'busy', 'Another change to this database is still running. Try again in a moment.');
        }
        $before = $this->project->catalog();
        try {
            $rehearsal = new \Socket\Core\Rest\Rehearsal;
            $done = null;
            try {
                $this->db->transaction(function () use ($statements, $dry, $then, $rows, $reads, $before, $rehearsal, &$done) {
                    $this->catalog = clone $before;
                    $this->results = $this->session = $this->local = [];
                    $this->changed = $this->fresh = false;
                    $known = count($before->stored);
                    $postgres = new Postgres($this->db);
                    $kept = $rows || $this->system ? '' : $postgres->kept();
                    foreach ($statements as $statement) {
                        $this->statement($statement);
                    }
                    if (! $reads && ($this->changed || ! $rows || $postgres->print() !== $before->print)) {
                        if ($kept !== '' && $postgres->kept() !== $kept) {
                            throw new SqlError('This changes tables or functions that belong to Socket', '42501');
                        }
                        $this->settle();
                    }
                    if ($then !== null && ! $dry) {
                        $this->project->useCatalog($this->catalog);
                        $then();
                    }
                    $done = ['results' => $this->results, 'notes' => array_map(fn ($item) => "{$item['name']}: {$item['reason']}", array_slice($this->catalog->stored, $known))];
                    if ($dry) {
                        throw $rehearsal;
                    }
                });
                $this->project->useCatalog($this->catalog);
            } catch (\Throwable $error) {
                $this->project->useCatalog($before);
                if ($error !== $rehearsal) {
                    throw $error;
                }
            }

            return $done;
        } finally {
            if ($locked) {
                $this->db->unlock('schema:'.$this->project->ref());
            }
        }
    }

    /** Reads what the script made, closes what it left open, and writes the catalog down */
    private function settle(): void
    {
        $postgres = new Postgres($this->db);
        if (! $this->changed && $postgres->print() === $this->catalog->print) {
            return;
        }
        $postgres->fill($this->catalog, true);
        $postgres->close($this->catalog);
        $this->catalog->print = $postgres->print();
        $this->project->store()->save($this->catalog);
        $this->changed = false;
    }

    /** What a script made so far, when a statement needs to know */
    private function look(): void
    {
        if ($this->fresh) {
            return;
        }
        $postgres = new Postgres($this->db);
        $postgres->fill($this->catalog, true);
        $this->fresh = true;
    }

    private function key(array $name): string
    {
        return ($name[0] ?? 'public').'.'.$name[1];
    }

    private function columnMust(array $table, string $name): array
    {
        return $table['columns'][$name] ?? throw new SqlError("column \"{$name}\" of relation \"{$table['name']}\" does not exist", '42703');
    }

    private function keep(string $kind, string $name, string $sql, string $reason): void
    {
        $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => $item['kind'] !== $kind || $item['name'] !== $name));
        $this->catalog->stored[] = ['kind' => $kind, 'name' => $name, 'sql' => $sql, 'reason' => $reason];
        $this->changed = true;
    }

    // ------------------------------------------------------------------ one statement

    private function statement(string $sql): void
    {
        preg_match_all('/[a-z_][\w$]*/i', substr($sql, 0, 300), $m);
        $words = strtolower(implode(' ', array_slice($m[0], 0, 6)));
        $is = fn (string $pattern) => preg_match("/^(?:{$pattern})\\b/", $words) === 1;
        $role = $this->session['role'] ?? '';
        if ($role !== '' && ! $is('select|insert|update|delete|with|values|explain|table|do|set|reset|begin|commit|end|start|rollback')) {
            throw new SqlError("permission denied: the role {$role} cannot do this", '42501');
        }
        if ($this->db->veiled) {
            match (true) {
                $is('begin|start transaction') => null,
                $is('commit|end|rollback|abort') => $this->commit(),
                $is('set|reset') => $this->set($sql),
                $is('select|with|values|table|explain|show') => $this->rows($sql),
                default => throw new SqlError('cannot execute '.strtoupper(explode(' ', $words)[0]).' in a read-only transaction', '25006'),
            };

            return;
        }
        $rights = $is('grant|revoke|alter default privileges');
        $this->fresh = $rights && $this->fresh;
        match (true) {
            $is('begin|start transaction') => $this->db->raw('savepoint script'),
            $is('commit|end') => $this->commit(),
            $is('rollback|abort') => $this->rollback(),
            $is('set|reset') => $this->set($sql),
            $is('alter') && preg_match('/\sowner\s+to\s+\S+\s*$/i', $sql) === 1 => null,
            $is('create policy|alter policy|drop policy') => $this->policy(Parser::statement($sql)),
            $rights => $this->rights($sql),
            $is('create role|create user(?! mapping)|alter role|alter user(?! mapping)|drop role|drop user(?! mapping)|create group|alter database|reassign owned|vacuum|set session authorization') => null,
            $is('create extension') => $this->extension($sql),
            $is('drop extension') => $this->dropExtension(Parser::statement($sql)),
            $is('create event trigger') => $this->keep('event trigger', explode(' ', $words)[3] ?? 'event trigger', $sql, 'Only a superuser of the database can make an event trigger'),
            $is('alter publication|drop publication') => $this->publication($sql),
            $is('do') => $this->block($sql),
            $is('alter table') && preg_match('/\brow\s+level\s+security\b/i', $sql) === 1 => $this->closedAnyway($sql),
            $is('create( unique)? index concurrently|drop index concurrently|reindex') => $this->plain(preg_replace('/\bconcurrently\b/i', '', $sql, 1)),
            $is('select|insert|update|delete|with|values|table|merge|explain|show') => $this->rows($sql),
            $is('create view|create or replace view|create recursive view') => $this->view($sql),
            default => $this->plain($sql),
        };
        $this->fresh = $rights && $this->fresh;
    }

    /** Here a view never shows more than its reader may see, so the word for that can go where Postgres is too old to know it */
    private function view(string $sql): void
    {
        $this->plain((int) $this->db->version >= 15 ? $sql : preg_replace_callback('/^([^()]*?\bwith\s*)\(([^()]*)\)(\s*as\b)/is', function (array $m) {
            $left = array_filter(array_map(trim(...), explode(',', $m[2])), fn ($one) => ! str_starts_with(strtolower($one), 'security_invoker'));

            return $left === [] ? preg_replace('/\bwith\s*$/i', '', $m[1]).ltrim($m[3]) : $m[1].'('.implode(', ', $left).')'.$m[3];
        }, $sql, 1));
    }

    private function plain(string $sql): void
    {
        if ($this->db->veiled) {
            throw new SqlError('cannot execute this in a read-only transaction', '25006');
        }
        $this->db->raw($sql);
    }

    /** What is announced from now on, the rest of this script included */
    private function publication(string $sql): void
    {
        $this->plain($sql);
        $this->settle();
    }

    /** Every table is closed until a policy opens it, whatever a script says */
    private function closedAnyway(string $sql): void
    {
        $rest = preg_replace('/,?\s*\b(?:no\s+)?(?:enable|disable|force)\s+row\s+level\s+security\b\s*,?/i', '', $sql);
        if (! preg_match('/^alter\s+table\s+(if\s+exists\s+)?(only\s+)?(?:"(?:[^"]|"")+"|[\w$]+)(\s*\.\s*(?:"(?:[^"]|"")+"|[\w$]+))?\s*$/i', $rest)) {
            $this->plain($rest);

            return;
        }
        // The table has to be there all the same
        $node = Parser::statement($sql);
        if (empty($node['if']) && ! $this->exists($node['name'])) {
            throw new SqlError("relation \"{$node['name'][1]}\" does not exist", '42P01');
        }
    }

    private function exists(array $name): bool
    {
        return (bool) $this->db->value('select to_regclass(?) is not null', [Db::quote($name[0] ?? 'public').'.'.Db::quote($name[1])]);
    }

    private function rows(string $sql): void
    {
        // Who runs it is a setting here, and only that setting
        if (stripos($sql, 'set_config') !== false) {
            $this->results[] = $this->aside(fn () => $this->configure($sql));

            return;
        }
        $this->results[] = $this->aside(fn () => $this->person(fn () => $this->ask($sql), $sql));
    }

    /**
     * The rows of one statement. That of somebody who may only look never stands in the text that is sent.
     * Postgres takes it as a value and runs it inside a function, where it can only be one statement that
     * gives rows, and where nothing ends the transaction, however it is written.
     */
    private function ask(string $sql): array
    {
        if (! $this->db->veiled) {
            return $this->engine->read($this->db->raw($sql));
        }
        foreach (Lexer::tokens($sql) as [$type, $word]) {
            // What others are running right now, and stopping it. The one thing here that is only asked of the text
            if (in_array($type, ['id', 'qid'], true) && preg_match('/^pg_(stat_activity|stat_get_.*activity.*|terminate_backend|cancel_backend)$/i', (string) $word)) {
                throw new SqlError("permission denied for {$word}", '42501');
            }
        }
        $this->db->run('select socket.look(?)', [$sql]);
        $rows = $this->engine->read($this->db->raw('fetch all from socket_look'));
        $this->db->raw('close socket_look');

        return $rows;
    }

    /** What a statement of somebody who may only look sets on the connection ends with that statement */
    private function aside(\Closure $work): mixed
    {
        if (! $this->db->veiled) {
            return $work();
        }
        $this->db->raw('savepoint socket_aside');
        try {
            return $work();
        } finally {
            $this->db->raw('rollback to savepoint socket_aside');
        }
    }

    // ------------------------------------------------------------------ running as somebody

    private function setting(string $name, ?string $value, bool $local): void
    {
        if ($local) {
            $this->local += [$name => $this->session[$name] ?? null];
        } else {
            unset($this->local[$name]);
        }
        if ($name === 'role') {
            $value = in_array($value, [null, '', 'none', 'postgres', 'supabase_admin', 'service_role'], true) ? '' : $value;
            if ($value !== '' && ! in_array($value, Caller::ROLES, true)) {
                throw new SqlError("role \"{$value}\" does not exist", '22023');
            }
        }
        $this->session[$name] = (string) $value;
    }

    private function commit(): void
    {
        foreach ($this->local as $name => $value) {
            $this->session[$name] = (string) $value;
        }
        $this->local = [];
    }

    private function rollback(): void
    {
        $this->commit();
        try {
            $this->db->raw('rollback to savepoint script');
        } catch (DbError) {
            throw new SqlError('there is no transaction in progress', '25P01');
        }
    }

    private function set(string $sql): void
    {
        if ($this->db->veiled && ! preg_match('/^(?:re)?set\s+(?:session\s+|local\s+)?["\']?(?:role|request\.|all)\b/i', $sql)) {
            $this->setForLooking($sql);

            return;
        }
        if (preg_match('/^set\s+constraints\b/i', $sql)) {
            $this->plain($sql);

            return;
        }
        $node = Parser::statement($sql);
        if ($node['name'] === null) {
            $this->session = $this->local = [];
        } elseif ($node['name'] !== '') {
            $this->setting($node['name'], $node['value'], $node['local']);
        } else {
            // It ends with this script, because the connection goes on to do other work
            preg_match('/^reset\b/i', $sql) ? $this->plain($sql) : $this->plain(preg_replace('/^set\s+(session\s+|local\s+)?/i', 'set local ', $sql));
        }
    }

    private function setForLooking(string $sql): void
    {
        if (preg_match('/^(reset|set\s+(session\s+|local\s+)?statement_timeout)\b/i', $sql)) {
            return;
        }
        if (! preg_match("/^set\s+(?:session\s+|local\s+)?(lock_timeout|search_path|timezone|work_mem)\s*(?:=|\bto\b)\s*([\w\s,.\"\$'\/+-]+)$/iD", $sql, $m)) {
            throw new SqlError('Somebody who may only look cannot change this setting', '42501');
        }
        $this->db->run('select set_config(?, ?, true)', [strtolower($m[1]), trim(str_replace("'", '', $m[2]))]);
    }

    /** `select set_config('role', 'authenticated', true), set_config('request.jwt.claims', …)` */
    private function configure(string $sql): array
    {
        $asks = fn (string $name) => $name === 'role' || str_starts_with($name, 'request.');
        $done = $this->person(fn () => $this->ask(preg_replace("/(set_config\\s*\\(\\s*)'role'/i", "\$1'socket.asked'", $sql)), $sql);
        preg_match_all("/set_config\\s*\\(\\s*'([^']+)'/i", $sql, $m);
        foreach (array_unique($m[1]) as $name) {
            $name = strtolower($name);
            if ($asks($name)) {
                $value = $this->db->value('select current_setting(?, true)', [$name === 'role' ? 'socket.asked' : $name]);
                $this->setting($name, $value, true);
            }
        }

        return $done;
    }

    /** Runs the work the way the script asked: as the owner, or the way a person would see it */
    private function person(\Closure $work, string $sql): mixed
    {
        $role = $this->session['role'] ?? '';
        $claims = json_decode($this->session['request.jwt.claims'] ?? '', true);
        $claims = is_array($claims) ? $claims : [];
        $more = array_filter($this->session, fn ($value, $name) => $value !== '' && ! in_array($name, ['role', 'request.jwt.claims'], true), ARRAY_FILTER_USE_BOTH);
        if ($role === '' && $claims === [] && $more === []) {
            return $work();
        }
        $caller = new Caller($role === '' ? 'service_role' : $role, $claims + ($role === '' ? [] : ['role' => $role]), $more);
        // What the script made so far has to be closed before somebody else looks at it
        $this->db->reading ? $this->look() : $this->settle();
        $this->project->useCatalog($this->catalog);
        $this->engine->mayOrFail($caller, $sql);
        $this->fresh = false;

        return $this->engine->as($caller, $work);
    }

    // ------------------------------------------------------------------ rights and policies

    private function rights(string $sql): void
    {
        $node = Parser::statement($sql);
        if ($node['k'] !== 'grant') {
            return;
        }
        $this->look();
        $this->grant($node);
        $this->changed = true;
    }

    private function policy(array $node): void
    {
        if ($node['k'] === 'drop') {
            foreach ($node['names'] as $name) {
                $table = $this->policyTable($node['table']);
                $this->db->raw('drop policy '.(empty($node['if']) ? '' : 'if exists ').Db::quote(is_array($name) ? $name[1] : $name).' on '.$table);
            }

            return;
        }
        $table = $this->policyTable($node['table']);
        if (str_starts_with($node['name'], Postgres::OWN) || str_starts_with((string) ($node['rename'] ?? ''), Postgres::OWN)) {
            throw new SqlError('Names that start with "'.Postgres::OWN.'" belong to Socket', '42939');
        }
        $name = ['schema' => $node['table'][0] ?? 'public', 'name' => $node['table'][1]];
        if ($node['k'] === 'create_policy') {
            $this->db->raw(Postgres::policySql($name, $node));

            return;
        }
        if ($node['rename'] !== null) {
            $this->db->raw('alter policy '.Db::quote($node['name'])." on {$table} rename to ".Db::quote($node['rename']));

            return;
        }
        // The parts that stay have to be known, because the roles stand inside them
        $this->look();
        foreach ($this->catalog->policies[$this->key($node['table'])] ?? [] as $policy) {
            if ($policy['name'] === $node['name']) {
                foreach (['roles', 'using', 'check'] as $part) {
                    $policy[$part] = $node[$part] ?? $policy[$part];
                }
                [$using, $check] = Postgres::guarded($policy);
                $this->db->raw('alter policy '.Db::quote($node['name'])." on {$table}".($using === null ? '' : " using ({$using})").($check === null ? '' : " with check ({$check})"));

                return;
            }
        }
        throw new SqlError("policy \"{$node['name']}\" for table \"{$node['table'][1]}\" does not exist", '42704');
    }

    private function policyTable(array $name): string
    {
        if (! $this->system && Catalog::isClosed($name[0] ?? 'public') && ! in_array($this->key($name), Applier::POLICY_TABLES, true)) {
            throw new SqlError("The schema \"{$name[0]}\" belongs to Socket", '42501');
        }

        return Dump::name($name[0] ?? 'public', $name[1]);
    }

    // ------------------------------------------------------------------ extensions

    /** Extensions of Supabase that Socket does itself, and the functions some of them need */
    private const STAND_INS = [
        'pg_cron' => '', 'pg_net' => '', 'supabase_vault' => '', 'pg_stat_statements' => '', 'pg_graphql' => '', 'pgmq' => null, 'http' => null, 'pgjwt' => null,
        'uuid-ossp' => "create or replace function extensions.uuid_generate_v4() returns uuid language sql volatile as 'select pg_catalog.gen_random_uuid()'",
        'moddatetime' => 'create or replace function extensions.moddatetime() returns trigger language plpgsql as $$ begin return jsonb_populate_record(new, jsonb_build_object(tg_argv[0], now())); end $$',
    ];

    private function extension(string $sql): void
    {
        $node = Parser::statement($sql);
        $name = $node['name'];
        $done = function () use ($name, $node) {
            $this->catalog->extensions[$name] = ['schema' => $node['schema'], 'stands_in' => true];
            $this->changed = true;
        };
        if ((self::STAND_INS[$name] ?? null) === '') {
            $done();

            return;
        }
        $schema = $node['schema'] ?? 'extensions';
        try {
            $this->db->transaction(function () use ($name, $schema) {
                $this->db->raw('create schema if not exists '.Db::quote($schema));
                $this->db->raw('create extension if not exists '.Db::quote($name).' with schema '.Db::quote($schema));
            });
        } catch (DbError $error) {
            if ($name === 'pgmq') {
                $was = $this->system;
                $this->system = true;
                foreach (Lexer::statements(Applier::queues()) as $statement) {
                    $this->statement($statement);
                }
                $this->system = $was;
                $done();

                return;
            }
            if (isset(self::STAND_INS[$name])) {
                $this->db->raw(self::STAND_INS[$name]);
                $done();

                return;
            }
            $this->keep('extension', $name, $sql, 'This host does not offer it: '.$error->getMessage());
        }
    }

    private function dropExtension(array $node): void
    {
        foreach ($node['names'] as $name) {
            $name = $name[1];
            $standsIn = ! empty($this->catalog->extensions[$name]['stands_in']);
            unset($this->catalog->extensions[$name]);
            $this->catalog->stored = array_values(array_filter($this->catalog->stored, fn ($item) => $item['kind'] !== 'extension' || $item['name'] !== $name));
            $this->changed = true;
            if ($standsIn && $name === 'pgmq') {
                $this->plain('drop schema if exists pgmq cascade');
            }
            if (! $standsIn) {
                $this->plain('drop extension '.($node['if'] ? 'if exists ' : '').Db::quote($name).($node['cascade'] ? ' cascade' : ''));
            }
        }
    }

    // ------------------------------------------------------------------ blocks

    /**
     * A DO block runs in Postgres. Statements in it that need the roles are taken out, noted down
     * when the block gets to them, and done right after it.
     */
    private function block(string $sql): void
    {
        $node = Parser::statement($sql);
        $body = $node['body'];
        $tokens = Lexer::tokens($body);
        $text = '';
        $at = 0;
        $found = false;
        $starts = true;
        foreach ($tokens as $index => $token) {
            $word = $token[0] === 'id' ? $token[1] : '';
            $next = $tokens[$index + 1][1] ?? '';
            // "create user mapping" is about another server and no role
            $ours = $starts && $token[2] >= $at && ($tokens[$index + 2][1] ?? '') !== 'mapping' && (in_array($word, ['grant', 'revoke'], true) || ($next === 'policy' && in_array($word, ['create', 'alter', 'drop'], true)) || ($word === 'alter' && in_array($next, ['default', 'role', 'user'], true)) || ($word === 'create' && in_array($next, ['role', 'user', 'extension'], true)));
            $dynamic = $starts && $token[2] >= $at && $word === 'execute';
            if ($ours || $dynamic) {
                for ($end = $index; $tokens[$end][0] !== 'end' && ! ($tokens[$end][0] === 'op' && $tokens[$end][1] === ';'); $end++) {
                    if ($dynamic && $end > $index && $tokens[$end][0] === 'id' && in_array($tokens[$end][1], ['into', 'using'], true)) {
                        break;
                    }
                }
                $inside = substr($body, $tokens[$index + ($dynamic ? 1 : 0)][2], $tokens[$end][2] - $tokens[$index + ($dynamic ? 1 : 0)][2]);
                $text .= substr($body, $at, $token[2] - $at).($dynamic ? "execute socket.instead({$inside}) " : 'perform socket.instead('.Dump::text($inside).')');
                $at = $tokens[$end][2];
                $found = true;
            }
            $starts = ($token[0] === 'op' && $token[1] === ';') || in_array($word, ['begin', 'then', 'else', 'loop'], true);
        }
        if (! $found) {
            $this->person(fn () => $this->db->raw($sql), '');

            return;
        }
        $this->db->raw('create temporary table if not exists socket_later (id serial, sql text not null) on commit drop');
        $this->db->raw('delete from socket_later');
        $this->fresh = false;
        $this->person(fn () => $this->db->raw('do language '.Dump::id($node['language']).' '.Dump::text($text.substr($body, $at))), '');
        foreach ($this->db->column('select sql from socket_later order by id') as $later) {
            try {
                $this->db->transaction(fn () => $this->statement($later));
            } catch (DbError|SqlError $error) {
                // Blocks are how scripts say "unless it is there already"
                if ($error->sqlstate !== '42710') {
                    throw $error;
                }
            }
        }
        $this->db->raw('delete from socket_later');
    }
}
