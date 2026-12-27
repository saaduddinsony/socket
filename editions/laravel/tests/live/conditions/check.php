<?php

/*
 * Statements with every kind of condition and policy: always true, never true, null, contradictory, with
 * empty lists. What each one reads and changes was written down by a plain Postgres, see make().
 *
 *   php check.php run  <mysql|pgsql> <host> <port> <database> <user> <password>      compares an engine of Socket with expected.json
 *   php check.php make <host> <port> <database> <superuser> <password> <how many>    writes expected.json, on a plain Postgres
 */

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Host;
use Socket\Core\Project;
use Socket\Core\Schema\Applier;
use Socket\Core\Schema\Setup;

require dirname(__DIR__, 3).'/vendor/autoload.php';

const EXPECTED = __DIR__.'/expected.json';
const ROWS = "(1,1,'one',true,'{1,2}'),(2,2,'two',false,'{}'),(3,3,null,null,null),(4,null,'four',true,'{4}'),(5,null,null,null,null),(6,0,'',false,'{0}'),(7,1,'null',true,'{1,null}'),(8,8,'x',null,'{null}')";

/** @return array<string,?list<string>> the policies of each table */
function policies(): array
{
    $all = fn (string $test) => "for all using ({$test}) with check ({$test})";

    return [
        'open' => [$all('true')], 'no' => [$all('false')], 'nul' => [$all('null')], 'one' => [$all('1=0')], 'some' => [$all('a > 1')], 'maybe' => [$all('c')], 'two' => [$all('c'), $all('a > 1')], 'both' => [$all('true'), $all('false')],
        'notin' => [$all('a not in (1, null)')], 'anye' => [$all("a = any('{}')")], 'alle' => [$all("a <> all('{}')")], 'none' => [], 'chk' => ['for all with check (true)'], 'chku' => ['for select using (true)', 'for update with check (true)'], 'useonly' => ['for all using (a > 0)'],
        'sel' => ['for select using (a > 1)', 'for insert with check (true)', 'for update using (true)', 'for delete using (true)'], 'selno' => ['for select using (false)', 'for insert with check (true)', 'for update using (true) with check (true)', 'for delete using (true)'],
        'upd' => ['for select using (true)', 'for update using (c) with check (a is not null)', 'for insert with check (a > 0)', 'for delete using (not c)'],
        'restr' => ['for all using (true)', 'as restrictive for all using (a > 1)'], 'restn' => ['for all using (true)', 'as restrictive for all using (null)'], 'ronly' => ['as restrictive for all using (true)'], 'rins' => ['for all using (true)', 'as restrictive for insert with check (a > 5)'],
        'other' => ['for all to authenticated using (true)'], 'pub' => ['for all to public using (c is not true)'], 'dsel' => ['for select using (true)', "for delete using (d && '{}')", "for update using (not (d && '{}'))"], 'nex' => [$all('id not in (select a from u where a is not null)')],
    ];
}

function schema(): string
{
    $sql = "create table u (id int primary key, a int, b text); insert into u values (1,1,'one'),(2,null,null),(3,7,'x'); alter table u enable row level security; create policy p on u for all using (true) with check (true);";
    foreach (policies() as $name => $list) {
        $sql .= "create table t_{$name} (id int primary key, a int, b text, c boolean, d int[]); insert into t_{$name} values ".ROWS."; alter table t_{$name} enable row level security;";
        foreach ($list as $index => $policy) {
            $sql .= "create policy p{$index} on t_{$name} {$policy};";
        }
    }

    return $sql;
}

function pick(array $list): string
{
    return (string) $list[mt_rand(0, count($list) - 1)];
}

function atom(string $q): string
{
    [$n, $s] = [pick(['0', '1', '2', '3', 'null']), pick(["'one'", "''", 'null', "'%'", "'o%'"])];

    return pick(['true', 'false', 'null', '1=1', '1=0', '1=null', 'null is null', 'null is not null', "'x'='y'", '0::boolean', '(null::boolean)', 'not null', 'not true', 'not false',
        "{$q}a = {$n}", "{$q}a <> {$n}", "{$q}a > {$n}", "{$q}a <= {$n}", "{$q}a is null", "{$q}a is not null", "{$q}a in ({$n})", "{$q}a in (1, {$n})", "{$q}a not in ({$n})", "{$q}a not in (1, {$n})",
        "{$q}a in (select a from u where false)", "{$q}a not in (select a from u where false)", "{$q}a in (select a from u)", "{$q}a not in (select a from u)", "{$q}a not in (select a from u where a is not null)",
        'exists (select 1 from u where false)', 'not exists (select 1 from u where false)', "exists (select 1 from u where u.a = {$q}a)", "not exists (select 1 from u where u.a = {$q}a)",
        "{$q}a = any('{}')", "{$q}a <> all('{}')", "{$q}a = any('{1,null}')", "{$q}a <> all('{1,null}')", "{$q}a <> all('{1,2}')", "{$q}a = any(null::int[])", "{$q}a = any(array[]::int[])", "{$q}a = any({$q}d)", "{$q}a <> all({$q}d)",
        "{$q}a between {$n} and 3", "{$q}a not between {$n} and 3", "{$q}a is distinct from {$n}", "{$q}a is not distinct from {$n}", "{$q}b = {$s}", "{$q}b <> {$s}", "{$q}b like {$s}", "{$q}b not like {$s}", "{$q}b ilike {$s}", "{$q}b ~ 'o'", "{$q}b !~ 'o'", "{$q}b in ('one', {$s})", "{$q}b not in ('one', {$s})",
        "{$q}c", "not {$q}c", "{$q}c is true", "{$q}c is not true", "{$q}c is false", "{$q}c is not false", "{$q}c is unknown", "{$q}c is null", "{$q}c = false", "{$q}c <> true",
        "{$q}d && '{}'", "not ({$q}d && '{}')", "{$q}d @> '{}'", "{$q}d <@ '{}'", "{$q}d && '{1,4}'", "not ({$q}d && '{1,4}')", "{$q}d @> '{1}'", "not ({$q}d @> '{1}')", "{$q}d <@ '{1,2,3}'", "{$q}d = '{}'", "{$q}d <> '{}'", "array_length({$q}d, 1) > 0",
        "coalesce({$q}c, false)", "coalesce({$q}a > 1, true)", "case when {$q}a > 1 then true end", "case when {$q}a > 1 then true else false end", "nullif({$q}a, 1) is null", "{$q}a = {$q}a", "({$q}a, {$q}id) = (1, 1)", "({$q}a, {$q}id) = (1, null)", "({$q}a, {$q}id) <> (1, 1)", "({$q}a, {$q}id) in ((1, 1), (2, null))",
        "{$q}a = 1 is true", "{$q}a > 1 is not true", "length({$q}b) = 0", "greatest({$q}a, null) = 1",
        '(select false)', '(select null::boolean)', '(select true where false)', '(select bool_and(false) from u where false)', '(select count(*) from u where false) = 0', '(select max(a) from u where false) is null']);
}

function condition(int $depth, string $q = ''): string
{
    if ($depth === 0 || mt_rand(0, 3) === 0) {
        return atom($q);
    }
    $part = fn () => condition($depth - 1, $q);

    return match (mt_rand(0, 3)) {
        0 => "({$part()} and {$part()})", 1 => "({$part()} or {$part()})", 2 => "(not {$part()})", 3 => "({$part()} and {$part()} or {$part()})",
    };
}

/** @return array{0:string,1:string} the table and the statement */
function statement(int $kind): array
{
    $t = 't_'.pick(array_keys(policies()));
    [$c, $x, $tc, $v] = [condition(mt_rand(0, 3)), condition(mt_rand(0, 2), 'x.'), condition(mt_rand(0, 2), "{$t}."), pick(['9', '0', 'null', '1'])];
    $back = pick([' returning id', ' returning id', '']);

    return [$t, match ($kind % 18) {
        0 => "select id from {$t} where {$c}",
        1 => "select id from {$t} where {$c} for update",
        2, 3, 4 => "update {$t} set a = 50 where {$c}{$back}",
        5, 6, 7 => "delete from {$t} where {$c}{$back}",
        8 => "select x.id, u.id as uid from {$t} x join u on {$x}",
        9 => "select x.id, u.id as uid from {$t} x left join u on {$x}",
        10 => "insert into {$t} (id, a, b, c, d) values (1, {$v}, 'n', true, '{9}'), (20, 9, 'n', true, '{9}') on conflict (id) do update set b = 'up' where {$tc}{$back}",
        11 => "insert into {$t} (id, a, b, c, d) values (1, {$v}, 'n', true, '{9}'), (21, 5, 'n', true, '{9}') on conflict (id) do nothing{$back}",
        12 => "insert into {$t} (id, a, b, c, d) values (".pick(['1', '2', '3', '4', '30']).", {$v}, 'n', true, '{9}') on conflict (id) do update set a = excluded.a, c = ".pick(['true', 'false', 'null']),
        13 => "select count(*) filter (where {$c}) as n, count(*) as m from {$t}",
        14 => "update {$t} set a = u.a from u where {$t}.id = u.id and {$tc}".str_replace(' id', " {$t}.id", $back),
        15 => "delete from {$t} using u where {$t}.id = u.id and {$tc}".str_replace(' id', " {$t}.id", $back),
        16 => "select c, count(*) as n from {$t} group by c having ".pick(['true', 'false', 'null', 'count(*) > 1', 'count(*) > null', 'not (count(*) > 1)', 'bool_and(a > 0)', 'not bool_or(a > 0)']),
        17 => "select id from {$t} where {$c} order by id ".pick(['limit 0', 'limit 1', 'limit null', 'offset 0', 'limit 2 offset 1', 'limit 0 offset 0']),
    }];
}

/** Rows in a form that is the same everywhere */
function shape(array $rows): string
{
    $value = fn (mixed $one) => $one === null ? '~' : (is_bool($one) ? ($one ? 't' : 'f') : (string) $one);
    $lines = array_map(fn ($row) => implode(',', array_map($value, array_values($row))), array_filter($rows));
    sort($lines);

    return implode(' ', $lines);
}

function make(string $host, string $port, string $database, string $user, string $password, string $count): void
{
    $db = new PDO("pgsql:host={$host};port={$port};dbname={$database}", $user, $password, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
    foreach (['anon', 'authenticated'] as $role) {
        $db->query("select 1 from pg_roles where rolname = '{$role}'")->fetch() ?: $db->exec("create role {$role} nologin");
    }
    $db->exec(schema().'grant all on all tables in schema public to anon;');
    mt_srand(20261227);
    $cases = [];
    for ($n = 0; $n < (int) $count; $n++) {
        [$table, $sql] = statement($n);
        $db->beginTransaction();
        try {
            $db->exec('set local role anon');
            $rows = shape($db->query($sql)->fetchAll());
            $db->exec('reset role');
            $cases[] = [$sql, $rows, shape($db->query("select id, a, b from {$table}")->fetchAll())];
        } catch (PDOException $error) {
            // Only what a policy forbids may fail here
            $error->getCode() === '42501' || throw $error;
            $cases[] = [$sql, 'error '.$error->getCode(), null];
        }
        $db->rollBack();
    }
    $before = shape($db->query('select id, a, b from t_open')->fetchAll());
    // Most statements leave the table as it was
    $lines = array_map(fn ($case) => json_encode($case[2] === $before ? array_slice($case, 0, 2) : $case, JSON_UNESCAPED_SLASHES), $cases);
    file_put_contents(EXPECTED, '{"before": '.json_encode($before).", \"cases\": [\n".implode(",\n", $lines)."\n]}\n");
    echo count($cases)." statements\n";
}

function run(string $driver, string $host, string $port, string $database, string $user, string $password): int
{
    $db = Db::connect(['driver' => $driver, 'host' => $host, 'port' => (int) $port, 'database' => $database, 'username' => $user, 'password' => $password]);
    $folder = sys_get_temp_dir().'/socket-conditions-'.getmypid();
    mkdir($folder);
    $project = new Project($db, ['ref' => 'default', 'name' => 'Conditions', 'prefix' => 'sk_', 'jwt_secret' => 'x', 'url' => 'http://localhost', 'data_dir' => $folder, 'anon_key' => 'a', 'service_key' => 'b'], [], null);
    if ($db->mysql) {
        $project->store()->create();
        Applier::prepare($db, 'sk_');
        (new Applier($project))->sql(preg_replace('/^--.*$/m', '', file_get_contents(dirname(__DIR__, 3).'/packages/core/resources/system.sql')), false, true);
    } else {
        Setup::bring($project);
    }
    $engine = $project->engine();
    $engine->script(schema());
    ['before' => $before, 'cases' => $cases] = json_decode(file_get_contents(EXPECTED), true);
    $wrong = 0;
    foreach ($cases as $case) {
        [$sql, $rows, $after] = $case + [2 => $before];
        preg_match('/\bt_[a-z]+/', $sql, $table);
        $found = null;
        try {
            $engine->transaction(function () use ($engine, $sql, $table, &$found) {
                $answer = shape($engine->run(new Caller('anon', ['role' => 'anon']), $sql)['rows']);
                $found = [$answer, shape($engine->run(Caller::service(), "select id, a, b from {$table[0]}")['rows'])];
                throw new LengthException;
            });
        } catch (LengthException) {
        } catch (Throwable $error) {
            $found = ['error '.($error->sqlstate ?? $error->errorCode ?? get_class($error).' '.$error->getMessage()), null];
        }
        if ($found !== [$rows, $after]) {
            $wrong++;
            $count = fn (?string $state) => $state === null ? 'an error' : count(explode(' ', $state)).' rows';
            echo "{$sql}\n  before:   {$count($before)}\n  expected: {$rows}, then {$count($after)}: {$after}\n  found:    {$found[0]}, then {$count($found[1])}: {$found[1]}\n";
        }
    }
    @rmdir($folder);
    echo count($cases)." statements, {$wrong} wrong\n";

    return $wrong === 0 ? 0 : 1;
}

$what = $argv[1] ?? '';
exit($what === 'make' ? (make(...array_slice($argv, 2)) ?? 0) : run(...array_slice($argv, 2)));
