<?php

namespace Socket\Core\Schema;

use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;
use Socket\Core\Sql\Types;

/**
 * Reads a Postgres database into the catalog, and keeps its tables closed.
 *
 * The one user of a shared host owns every table, and a request is told apart by a setting. So row
 * security is forced on every table: the owner gets in through a policy that asks for the setting,
 * and the policies of an app ask which role it is. The catalog shows them the way they were written.
 */
final class Postgres
{
    /** The name a function that runs as its owner goes by. The policies let it in. */
    public const DEFINER = 'socket:definer';

    /** Policies and triggers of this name are Socket's own, and nobody else sees them */
    public const OWN = 'socket:';

    /** Schemas whose tables and functions no script may change */
    private const KEPT = ['auth', 'storage', 'realtime', 'cron', 'net', 'vault', 'ai', 'socket', 'supabase_functions'];

    /** @var array<int,array> what stands in the database for each table: is it closed, and by which policies */
    private array $state = [];

    public function __construct(private Db $db) {}

    private const NOT_OURS = "n.nspname !~ '^(pg_|information_schema$)'";

    private const NO_EXTENSION = "not exists (select 1 from pg_depend as x where x.objid = o.oid and x.deptype = 'e')";

    /** A few numbers that change with every change to the schema, whoever makes it */
    public function print(): string
    {
        $own = 'select c.oid from pg_class as c join pg_namespace as n on n.oid = c.relnamespace where '.self::NOT_OURS;
        $sum = fn (string $from) => "(select count(*) || '.' || coalesce(sum(o.xmin::text::bigint), 0) from {$from})";

        // The word in front changes when more is read than before, so that an update reads a database again
        return (string) $this->db->value("with own as materialized ({$own}) select concat_ws('/', 'parts', ".implode(', ', [
            $sum('pg_class as o join own on own.oid = o.oid'), $sum('pg_attribute as o join own on own.oid = o.attrelid where o.attnum > 0'),
            $sum('pg_attrdef as o'), $sum('pg_index as o join own on own.oid = o.indexrelid'), $sum('pg_constraint as o join own on own.oid = o.conrelid'), $sum('pg_policy as o'),
            $sum('pg_trigger as o where not o.tgisinternal'), $sum('pg_proc as o join pg_namespace as n on n.oid = o.pronamespace where '.self::NOT_OURS), $sum('pg_enum as o'),
            $sum('pg_publication_rel as o'), $sum('pg_extension as o'), $sum('pg_namespace as o'), $sum('pg_description as o where o.objoid >= 16384'),
        ]).')');
    }

    // ------------------------------------------------------------------ reading

    /**
     * Fills the catalog from the database. What Postgres does not know, such as the rights of the
     * roles, is taken from what was known before.
     *
     * @param  bool  $script  a script of ours just ran, so a table is the same one when its number is
     */
    public function fill(Catalog $catalog, bool $script = false): void
    {
        $old = clone $catalog;
        foreach (['schemas', 'tables', 'enums', 'types', 'functions', 'policies', 'grants', 'columnGrants', 'triggers', 'publication', 'sequences'] as $part) {
            $catalog->{$part} = [];
        }
        $byReal = [];
        foreach ($old->tables as $key => $table) {
            if (isset($table['real'])) {
                $byReal[$table['real']] = $key;
            }
        }
        $catalog->schemas = $this->db->column('select nspname from pg_namespace as n where '.self::NOT_OURS." order by nspname <> 'public', oid");
        $catalog->usage = array_intersect_key($old->usage, array_flip($catalog->schemas));
        $catalog->comments = array_column($this->db->all("select nspname, obj_description(oid, 'pg_namespace') as said from pg_namespace as n where nspname <> 'public' and obj_description(oid, 'pg_namespace') is not null and ".self::NOT_OURS), 'said', 'nspname');
        $kept = array_diff_key($old->extensions, array_flip(array_keys(array_filter($old->extensions, fn ($item) => empty($item['stands_in'])))));
        $catalog->extensions = $kept;
        foreach ($this->db->all("select e.extname, n.nspname from pg_extension as e join pg_namespace as n on n.oid = e.extnamespace where e.extname <> 'plpgsql' order by e.extname") as $row) {
            $catalog->extensions[$row['extname']] = ['schema' => $row['nspname']];
        }
        foreach ($this->db->all('select n.nspname, o.typname, e.enumlabel from pg_type as o join pg_namespace as n on n.oid = o.typnamespace join pg_enum as e on e.enumtypid = o.oid where '.self::NOT_OURS.' and '.self::NO_EXTENSION.' order by o.oid, e.enumsortorder') as $row) {
            $catalog->enums["{$row['nspname']}.{$row['typname']}"][] = $row['enumlabel'];
        }
        $types = $this->db->all("select n.nspname, o.typname, o.typtype::text as kind, format_type(o.typbasetype, o.typtypmod) as base, o.typnotnull, o.typdefault,
            (select string_agg('constraint ' || quote_ident(c.conname) || ' ' || pg_get_constraintdef(c.oid), ' ' order by c.oid) from pg_constraint as c where c.contypid = o.oid and c.contype = 'c') as checks,
            (select json_object_agg(a.attname, format_type(a.atttypid, null) order by a.attnum) from pg_attribute as a where a.attrelid = o.typrelid and a.attnum > 0 and not a.attisdropped)::text as parts,
            (select string_agg(quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod), ', ' order by a.attnum) from pg_attribute as a where a.attrelid = o.typrelid and a.attnum > 0 and not a.attisdropped) as fields
            from pg_type as o join pg_namespace as n on n.oid = o.typnamespace left join pg_class as r on r.oid = o.typrelid where (o.typtype = 'd' or (o.typtype = 'c' and r.relkind = 'c')) and ".self::NOT_OURS.' and '.self::NO_EXTENSION.' order by o.oid');
        foreach ($types as $row) {
            if ($row['kind'] === 'c') {
                $catalog->composites["{$row['nspname']}.{$row['typname']}"] = json_decode($row['parts'] ?? '{}', true);
            }
            $catalog->types["{$row['nspname']}.{$row['typname']}"] = ($row['kind'] === 'd' ? 'create domain ' : 'create type ').Dump::name($row['nspname'], $row['typname']).' as '.($row['kind'] === 'd'
                ? $row['base'].($row['typdefault'] === null ? '' : " default {$row['typdefault']}").($row['typnotnull'] ? ' not null' : '').($row['checks'] === null ? '' : " {$row['checks']}") : "({$row['fields']})");
        }
        $names = $this->tables($catalog, $old, $byReal, $script);
        $this->constraints($catalog, $names);
        $this->indexes($catalog, $names);
        $this->functions($catalog, $old, $script);
        $this->policies($catalog, $names);
        $this->triggers($catalog, $names);
        foreach ($this->db->all("select n.nspname, o.relname, s.seqstart from pg_class as o join pg_namespace as n on n.oid = o.relnamespace join pg_sequence as s on s.seqrelid = o.oid
            where o.relkind = 'S' and ".self::NOT_OURS." and not exists (select 1 from pg_depend as d where d.objid = o.oid and d.deptype in ('a', 'i', 'e')) order by o.oid") as $row) {
            $catalog->sequences["{$row['nspname']}.{$row['relname']}"] = (int) $row['seqstart'];
        }
        foreach ($this->db->column("select schemaname || '.' || tablename from pg_publication_tables where pubname = 'supabase_realtime' order by 1") as $key) {
            if (isset($catalog->tables[$key])) {
                $catalog->publication[] = $key;
            }
        }
    }

    /** A type as the catalog names it. $alias has the columns typname, typtype and so on of pg_type. */
    private static function typeSql(string $type, string $mod = 'null'): string
    {
        return "(select case when coalesce(e.typtype, t.typtype) = 'e' then case when n.nspname = 'public' then '' else n.nspname || '.' end || coalesce(e.typname, t.typname) || case when e.oid is null then '' else '[]' end
            else format_type({$type}, {$mod}) end from pg_type as t left join pg_type as e on e.oid = t.typelem and t.typcategory = 'A' and e.typtype = 'e' join pg_namespace as n on n.oid = coalesce(e.typnamespace, t.typnamespace) where t.oid = {$type})";
    }

    /** How a column counts, where it is not the usual way: from 1, one by one, to the highest number */
    private static function counting(?string $text): array
    {
        if ($text === null) {
            return [];
        }
        [$start, $step, $low, $high, $cache, $again, $type] = json_decode($text, true, 8, JSON_BIGINT_AS_STRING);
        $top = ['smallint' => 32767, 'integer' => 2147483647][$type] ?? PHP_INT_MAX;
        $words = array_filter([
            $step !== 1 ? "increment by {$step}" : null, $step > 0 && $low !== 1 ? "minvalue {$low}" : null, $step > 0 && $high !== $top ? "maxvalue {$high}" : null,
            $step < 0 ? "minvalue {$low} maxvalue {$high}" : null, $start !== ($step > 0 ? $low : $high) ? "start with {$start}" : null, $cache !== 1 ? "cache {$cache}" : null, $again ? 'cycle' : null,
        ]);

        return $words === [] ? [] : ['counts' => implode(' ', $words)];
    }

    private static function plainDefault(?string $text): ?string
    {
        // 'ok'::mood and '{}'::text[] are written the way a person writes them
        return $text === null ? null : preg_replace("/^('(?:[^']|'')*')::(?:[\\w .]+|\"[^\"]+\")(?:\\([\\d,]+\\))?(\\[\\])?$/", '$1', $text);
    }

    private static function unwrap(?string $text): ?string
    {
        if ($text === null) {
            return null;
        }
        $text = trim($text);
        while (str_starts_with($text, '(') && str_ends_with($text, ')')) {
            $depth = 0;
            foreach (\Socket\Core\Sql\Lexer::tokens($text) as $token) {
                $depth += $token[0] !== 'op' ? 0 : ($token[1] === '(' ? 1 : ($token[1] === ')' ? -1 : 0));
                if ($depth === 0) {
                    if ($token[3] < strlen($text)) {
                        return $text;
                    }
                    break;
                }
            }
            $inside = trim(substr($text, 1, -1));
            if (Dump::isQuery($inside)) {
                return $text; // a query is a value only inside brackets
            }
            $text = $inside;
        }

        return $text;
    }

    /** @return array<int,string> the keys of the tables by their numbers */
    private function tables(Catalog $catalog, Catalog $old, array $byReal, bool $script): array
    {
        $names = [];
        $mine = (string) $this->db->value('select current_user');
        $rows = $this->db->all("select o.oid::bigint as oid, n.nspname, o.relname, o.relkind::text as relkind, case when o.relispartition then (select w.nspname || '.' || r.relname from pg_class as r join pg_namespace as w on w.oid = r.relnamespace where r.oid = pg_partition_root(o.oid)) end as whole,
            case when o.relispartition then (select json_build_array(w.nspname, r.relname, pg_get_expr(o.relpartbound, o.oid)) from pg_inherits as i join pg_class as r on r.oid = i.inhparent join pg_namespace as w on w.oid = r.relnamespace where i.inhrelid = o.oid)::text end as within,
            case when o.relkind = 'p' then pg_get_partkeydef(o.oid) end as parted, case when o.relkind = 'v' then (select json_agg(one) from unnest(o.reloptions) as one where one not like 'security_invoker=%')::text end as options, o.relrowsecurity, o.relforcerowsecurity, pg_has_role(o.relowner, 'usage') as mine, obj_description(o.oid, 'pg_class') as comment,
            case when o.relkind in ('v', 'm') then pg_get_viewdef(o.oid, true) end as sql from pg_class as o join pg_namespace as n on n.oid = o.relnamespace
            where o.relkind in ('r', 'p', 'v', 'm', 'f') and ".self::NOT_OURS.' and '.self::NO_EXTENSION." and (n.nspname, o.relname) not in (('socket', 'catalog'), ('vault', 'decrypted_secrets')) order by o.oid");
        foreach ($rows as $row) {
            $key = "{$row['nspname']}.{$row['relname']}";
            $real = (int) $row['oid'];
            $names[$real] = $key;
            $view = in_array($row['relkind'], ['v', 'm'], true);
            $was = $byReal[$real] ?? null;
            if (! $script && isset($old->tables[$key])) {
                $was = $key;
            }
            $catalog->tables[$key] = [
                'schema' => $row['nspname'], 'name' => $row['relname'], 'phys' => '', 'kind' => $view ? 'view' : 'table', 'columns' => [], 'pk' => [], 'unique' => [], 'fks' => [], 'checks' => [], 'indexes' => [],
                'rls' => true, 'rowid' => $view ? false : 'ctid', 'comment' => $row['comment'],
            ] + ($row['whole'] !== null ? ['part' => $row['whole'], 'within' => json_decode($row['within'], true)] : []) + ($row['parted'] !== null ? ['parted' => $row['parted']] : []) + ($row['options'] !== null ? ['options' => json_decode($row['options'], true)] : []) + ($view ? ['sql' => rtrim(trim((string) $row['sql']), ';'), 'materialized' => $row['relkind'] === 'm'] : [])
                + ['oid' => $was !== null ? $old->tables[$was]['oid'] : ($catalog->oid = max($catalog->oid, 20_000) + 400), 'real' => $real];
            $this->state[$real] = ['key' => $key, 'closed' => $row['relrowsecurity'] && $row['relforcerowsecurity'], 'table' => in_array($row['relkind'], ['r', 'p'], true), 'mine' => (bool) $row['mine'], 'policies' => [], 'triggers' => []];
            if ($was !== null) {
                $catalog->grants[$key] = $old->grants[$was] ?? [];
                if (isset($old->columnGrants[$was])) {
                    $catalog->columnGrants[$key] = $old->columnGrants[$was];
                }
            } else {
                $rights = Catalog::isReserved($row['nspname']) ? [] : $catalog->defaultRights($row['nspname']);
                $catalog->grants[$key] = $view ? array_map(fn ($list) => array_values(array_intersect(['select'], $list)), $rights) : $rights;
            }
        }
        $columns = $this->db->all('select a.attrelid::bigint as oid, a.attnum, a.attname, '.self::typeSql('a.atttypid', 'a.atttypmod')." as type, a.attnotnull, a.attidentity::text as identity, a.attgenerated::text as generated, pg_get_expr(d.adbin, d.adrelid) as def, col_description(a.attrelid, a.attnum) as comment,
            exists (select 1 from pg_depend as q join pg_class as s on s.oid = q.objid and s.relkind = 'S' where q.refobjid = a.attrelid and q.refobjsubid = a.attnum and q.deptype = 'a') as serial,
            (select json_build_array(s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle, s.seqtypid::regtype::text) from pg_depend as q join pg_sequence as s on s.seqrelid = q.objid where q.refobjid = a.attrelid and q.refobjsubid = a.attnum and q.classid = 'pg_class'::regclass and q.deptype in ('a', 'i') limit 1)::text as counts,
            (select quote_ident(w.nspname) || '.' || quote_ident(k.collname) from pg_collation as k join pg_namespace as w on w.oid = k.collnamespace join pg_type as t on t.oid = a.atttypid where k.oid = a.attcollation and a.attcollation <> t.typcollation) as collation
            from pg_attribute as a join pg_class as o on o.oid = a.attrelid join pg_namespace as n on n.oid = o.relnamespace left join pg_attrdef as d on d.adrelid = a.attrelid and d.adnum = a.attnum
            where a.attnum > 0 and not a.attisdropped and o.relkind in ('r', 'p', 'v', 'm', 'f') and ".self::NOT_OURS.' order by a.attrelid, a.attnum');
        foreach ($columns as $row) {
            $key = $names[$row['oid']] ?? null;
            if ($key === null) {
                continue;
            }
            $serial = $row['serial'] && str_starts_with((string) $row['def'], 'nextval(');
            $catalog->tables[$key]['columns'][$row['attname']] = [
                'name' => $row['attname'], 'type' => $row['type'], 'nullable' => ! $row['attnotnull'],
                'default' => $row['generated'] !== '' || $serial ? null : self::plainDefault($row['def']),
                'identity' => ['a' => 'always', 'd' => 'by default'][$row['identity']] ?? ($serial ? 'by default' : null),
                'generated' => $row['generated'] === '' ? null : self::unwrap($row['def']), 'num' => (int) $row['attnum'],
            ] + ($row['comment'] === null ? [] : ['comment' => $row['comment']]) + ($row['collation'] === null ? [] : ['collation' => $row['collation']]) + self::counting($row['counts']);
        }

        // A right on a column stays with it when it gets another name
        foreach ($catalog->columnGrants as $key => $roles) {
            $was = $byReal[$catalog->tables[$key]['real']] ?? $key;
            $before = array_column($old->tables[$was]['columns'] ?? [], 'num', 'name');
            $now = array_column($catalog->tables[$key]['columns'], 'name', 'num');
            foreach ($roles as $role => $rights) {
                foreach ($rights as $right => $list) {
                    $catalog->columnGrants[$key][$role][$right] = array_values(array_filter(array_map(fn ($name) => $now[$before[$name] ?? 0] ?? null, $list), fn ($name) => $name !== null));
                }
            }
        }

        return $names;
    }

    private function constraints(Catalog $catalog, array $names): void
    {
        $act = ['a' => 'no action', 'r' => 'restrict', 'c' => 'cascade', 'n' => 'set null', 'd' => 'set default'];
        $list = fn (string $keys, string $table) => "(select json_agg(a.attname order by k.at) from unnest({$keys}) with ordinality as k(n, at) join pg_attribute as a on a.attrelid = {$table} and a.attnum = k.n)::text";
        // Postgres 14 doesn't know that a link may empty only some of its columns
        $only = (int) $this->db->version >= 15 ? $list('o.confdelsetcols', 'o.conrelid') : 'null::text';
        // A link to a table in parts is kept once more for each part. Only the one that somebody wrote is listed.
        $rows = $this->db->all("select o.conrelid::bigint as oid, o.conname, o.contype::text as contype, {$list('o.conkey', 'o.conrelid')} as columns, o.confrelid::bigint as ref, {$list('o.confkey', 'o.confrelid')} as refcols,
            o.conparentid <> 0 or not o.conislocal as above, o.condeferrable, o.condeferred, o.convalidated, o.connoinherit, o.confmatchtype::text as match, {$only} as setcols,
            case when o.contype in ('x', 'u', 'p') then pg_get_constraintdef(o.oid) end as def, o.confdeltype::text as del, o.confupdtype::text as upd, pg_get_expr(o.conbin, o.conrelid) as expr from pg_constraint as o join pg_class as c on c.oid = o.conrelid join pg_namespace as n on n.oid = c.relnamespace
            where o.contype in ('p', 'u', 'f', 'c', 'x') and ".self::NOT_OURS."
            and not (o.contype = 'f' and o.conparentid <> 0 and exists (select 1 from pg_constraint as w where w.contype = 'f' and w.conrelid = o.conrelid and w.conkey = o.conkey and w.confrelid <> o.confrelid and w.confrelid in (select relid from pg_partition_ancestors(o.confrelid)))) order by o.oid");
        foreach ($rows as $row) {
            $key = $names[$row['oid']] ?? null;
            if ($key === null) {
                continue;
            }
            $table = &$catalog->tables[$key];
            $columns = json_decode($row['columns'] ?? '[]', true);
            $late = $row['condeferrable'] ? ' deferrable'.($row['condeferred'] ? ' initially deferred' : '') : '';
            // What is said beside the columns. 'above' is what a part has from the table it belongs to.
            $more = ($row['above'] ? ['above' => true] : []) + ($row['convalidated'] ? [] : ['unchecked' => true]);
            $words = $late !== '' || preg_match('/\) INCLUDE \(|NULLS NOT DISTINCT/', (string) $row['def']) ? ['def' => $row['def']] : [];
            if ($row['contype'] === 'x') {
                $table['excludes'][] = ['name' => $row['conname'], 'def' => $row['def']] + $more;
            } elseif ($row['contype'] === 'p') {
                $table['pk'] = $columns;
                $table['rowid'] = false;
                if ($row['conname'] !== "{$table['name']}_pkey" || $more + $words !== []) {
                    $table['pk_is'] = ['name' => $row['conname']] + $more + $words;
                }
            } elseif ($row['contype'] === 'u') {
                $table['unique'][] = ['name' => $row['conname'], 'columns' => $columns] + $more + $words;
            } elseif ($row['contype'] === 'c') {
                $table['checks'][] = ['name' => $row['conname'], 'expr' => self::unwrap($row['expr'])] + $more + ($row['connoinherit'] ? ['alone' => true] : []);
            } elseif (isset($names[$row['ref']])) {
                $table['fks'][] = ['name' => $row['conname'], 'columns' => $columns, 'ref' => explode('.', $names[$row['ref']], 2), 'refcols' => json_decode($row['refcols'], true), 'delete' => $act[$row['del']] ?? 'no action', 'update' => $act[$row['upd']] ?? 'no action']
                    + $more + ($late === '' ? [] : ['late' => $late]) + ($row['match'] === 'f' ? ['full' => true] : []) + ($row['setcols'] === null ? [] : ['only' => json_decode($row['setcols'], true)]);
            }
            unset($table);
        }
    }

    private function indexes(Catalog $catalog, array $names): void
    {
        $rows = $this->db->all("select i.indrelid::bigint as oid, o.relname, i.indisunique, m.amname, i.indnkeyatts, pg_get_expr(i.indpred, i.indrelid) as pred,
            pg_get_indexdef(i.indexrelid) as def, o.relispartition as above,
            -- Settings of its own, another order of nulls than usual, or another collation than its column's
            o.reloptions is not null or pg_get_indexdef(i.indexrelid) like '%NULLS NOT DISTINCT%' or exists (select 1 from generate_series(0, i.indnkeyatts - 1) as k where i.indoption[k] & 3 in (1, 2))
                or exists (select 1 from generate_series(0, i.indnkeyatts - 1) as k join pg_attribute as a on a.attrelid = i.indrelid and a.attnum = i.indkey[k] where i.indcollation[k] <> a.attcollation) as special,
            (select json_agg(json_build_array(case when i.indkey[k - 1] <> 0 then (select a.attname from pg_attribute as a where a.attrelid = i.indrelid and a.attnum = i.indkey[k - 1]) end, pg_get_indexdef(i.indexrelid, k, true),
                case when k <= i.indnkeyatts then (i.indoption[k - 1] & 1) = 1 end, case when k <= i.indnkeyatts then (select c.opcname from pg_opclass as c where c.oid = i.indclass[k - 1] and not c.opcdefault) end) order by k) from generate_series(1, i.indnatts) as k)::text as columns
            from pg_index as i join pg_class as o on o.oid = i.indexrelid join pg_am as m on m.oid = o.relam join pg_namespace as n on n.oid = o.relnamespace
            where ".self::NOT_OURS.' and not exists (select 1 from pg_constraint as c where c.conindid = i.indexrelid and c.contype in (\'p\', \'u\', \'x\')) order by o.oid');
        foreach ($rows as $row) {
            $key = $names[$row['oid']] ?? null;
            if ($key === null) {
                continue;
            }
            $columns = $include = [];
            foreach (json_decode($row['columns'], true) as $at => [$name, $text, $desc, $class]) {
                if ($at >= $row['indnkeyatts']) {
                    $include[] = $name;
                } else {
                    $columns[] = ['name' => $name, 'expr' => $name ?? self::unwrap($text), 'desc' => (bool) $desc, 'class' => $class];
                }
            }
            $catalog->tables[$key]['indexes'][] = ['name' => $row['relname'], 'unique' => (bool) $row['indisunique'], 'method' => $row['amname'], 'columns' => $columns, 'where' => self::unwrap($row['pred']), 'include' => $include, 'real' => true] + ($row['above'] ? ['above' => true] : []) + ($row['special'] ? ['def' => $row['def']] : []);
        }
    }

    private function functions(Catalog $catalog, Catalog $old, bool $script): void
    {
        $callers = $byReal = [];
        foreach ($old->functions as $key => $list) {
            foreach ($list as $function) {
                $callers[$key.'('.self::inputs($function).')'] = $function['grants'];
                if (isset($function['real'])) {
                    $byReal[$function['real']] = $function['grants'];
                }
            }
        }
        $own = implode(', ', array_map(fn ($name) => "'{$name}'", [...self::KEPT, 'extensions', 'graphql', 'graphql_public']));
        $rows = $this->db->all('select o.oid::bigint as oid, n.nspname, o.proname, l.lanname, o.prosrc, o.prosecdef, o.provolatile::text as volatile, o.proisstrict, o.proretset, '.self::typeSql('o.prorettype').' as returns, pg_get_functiondef(o.oid) as sql, to_json(o.proconfig)::text as config,
            (select json_agg(json_build_array(o.proargnames[k], '.self::typeSql('coalesce(o.proallargtypes[k], o.proargtypes[k - 1])').", coalesce(o.proargmodes[k]::text, 'i'), pg_get_function_arg_default(o.oid, k::int)) order by k)
                from generate_series(1, coalesce(array_length(o.proallargtypes, 1), o.pronargs)) as k)::text as args
            from pg_proc as o join pg_namespace as n on n.oid = o.pronamespace join pg_language as l on l.oid = o.prolang
            where o.prokind in ('f', 'p') and ".self::NOT_OURS." and n.nspname not in ({$own}) and ".self::NO_EXTENSION.' order by o.oid');
        foreach ($rows as $row) {
            $args = $table = [];
            $input = 0;
            foreach (json_decode($row['args'] ?? '[]', true) as [$name, $type, $mode, $default]) {
                $name = $name === '' ? null : $name;
                if ($mode === 't') {
                    $table[] = ['name' => $name, 'type' => $type];
                } else {
                    $args[] = ['name' => $name, 'type' => $type, 'mode' => ['i' => 'in', 'o' => 'out', 'b' => 'inout', 'v' => 'variadic'][$mode], 'default' => self::plainDefault($default)];
                }
            }
            $key = "{$row['nspname']}.{$row['proname']}";
            $function = [
                'args' => $args, 'returns' => $row['returns'], 'setof' => (bool) $row['proretset'], 'table' => $table === [] ? null : $table, 'language' => $row['lanname'], 'body' => $row['prosrc'], 'definer' => (bool) $row['prosecdef'],
                'volatile' => ['i' => 'immutable', 's' => 'stable', 'v' => 'volatile'][$row['volatile']], 'strict' => (bool) $row['proisstrict'],
                'sql' => rtrim(preg_replace('/^ SET application_name TO \''.self::DEFINER.'\'\n/m', '', (string) $row['sql'], 1)), 'schema' => $row['nspname'], 'name' => $row['proname'],
            ];
            $was = $script ? ($byReal[(int) $row['oid']] ?? null) : ($callers[$key.'('.self::inputs($function).')'] ?? $byReal[(int) $row['oid']] ?? null);
            $catalog->functions[$key][] = $function + ['grants' => $was ?? $catalog->defaultCallers($row['nspname']), 'off' => null, 'real' => (int) $row['oid'],
                'marked' => str_contains((string) $row['config'], 'application_name='.self::DEFINER)];
        }
    }

    private static function inputs(array $function): string
    {
        return implode(', ', array_map(fn ($arg) => $arg['type'], array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out')));
    }

    private function triggers(Catalog $catalog, array $names): void
    {
        $rows = $this->db->all("select o.tgrelid::bigint as oid, o.tgname, o.tgtype, o.tgenabled::text as enabled, o.tgparentid <> 0 as above, encode(o.tgargs, 'hex') as args, pg_get_triggerdef(o.oid, true) as def, n.nspname, p.proname,
            (select json_agg(a.attname order by k.at) from unnest(o.tgattr) with ordinality as k(n, at) join pg_attribute as a on a.attrelid = o.tgrelid and a.attnum = k.n)::text as columns
            from pg_trigger as o join pg_proc as p on p.oid = o.tgfoid join pg_namespace as n on n.oid = p.pronamespace where not o.tgisinternal order by o.oid");
        foreach ($rows as $row) {
            $key = $names[$row['oid']] ?? null;
            if ($key === null) {
                continue;
            }
            $args = $row['args'] === '' ? [] : array_slice(explode("\0", (string) hex2bin($row['args'])), 0, -1);
            if (str_starts_with($row['tgname'], self::OWN)) {
                $this->state[$row['oid']]['triggers'][$row['tgname']] = $args;

                continue;
            }
            $type = (int) $row['tgtype'];
            $catalog->triggers[$key][] = [
                'name' => $row['tgname'], 'events' => array_values(array_filter([$type & 4 ? 'insert' : null, $type & 8 ? 'delete' : null, $type & 16 ? 'update' : null, $type & 32 ? 'truncate' : null])),
                'columns' => json_decode($row['columns'] ?? '[]', true), 'each' => $type & 1 ? 'row' : 'statement', 'when' => preg_match('/ WHEN \((.*)\) EXECUTE (?:FUNCTION|PROCEDURE) /s', $row['def'], $m) ? self::unwrap($m[1]) : null,
                'args' => $args, 'timing' => $type & 2 ? 'before' : ($type & 64 ? 'instead of' : 'after'), 'function' => [$row['nspname'], $row['proname']], 'enabled' => $row['enabled'] !== 'D',
            ] + ($row['above'] ? ['above' => true] : []) + (in_array($row['enabled'], ['A', 'R'], true) ? ['mode' => $row['enabled']] : []);
        }
    }

    // ------------------------------------------------------------------ policies

    /** The conditions of a policy as this database holds them. @return array{0:?string,1:?string} */
    public static function guarded(array $policy): array
    {
        $roles = $policy['roles'] === [] ? null : Dump::text(Values::arrayText($policy['roles']));

        return array_map(fn (?string $expression) => match (true) {
            $expression === null => null,
            $policy['permissive'] => $roles === null ? $expression : "(select socket.who({$roles})) and ({$expression})",
            default => '(select '.($roles === null ? 'socket.owner()' : "socket.past({$roles})").") or ({$expression})",
        }, [$policy['using'], $policy['check']]);
    }

    public static function policySql(array $table, array $policy): string
    {
        [$using, $check] = self::guarded($policy);

        return rtrim(Dump::policy($table, ['roles' => [], 'using' => $using, 'check' => $check] + $policy), ';');
    }

    /** What a person wrote, without what guarded() put around it. @return array{0:?list<string>,1:string} */
    private static function plain(string $text): array
    {
        if (preg_match("/^\\(\\( SELECT socket\\.(?:who|past)\\('(\\{.*?\\})'::text\\[\\]\\) AS \\w+\\) (?:AND|OR)\\s+(.*)\\)$/s", $text, $m)) {
            return [array_map(strval(...), Values::parseArray(str_replace("''", "'", $m[1])) ?? []), (string) self::unwrap($m[2])];
        }
        if (preg_match('/^\(\( SELECT socket\.owner\(\) AS owner\) OR (.*)\)$/s', $text, $m)) {
            return [[], (string) self::unwrap($m[1])];
        }

        return [null, (string) self::unwrap($text)];
    }

    private function policies(Catalog $catalog, array $names): void
    {
        foreach ($this->db->all('select o.polrelid::bigint as oid, o.polname, o.polcmd::text as cmd, o.polpermissive, pg_get_expr(o.polqual, o.polrelid) as qual, pg_get_expr(o.polwithcheck, o.polrelid) as chk from pg_policy as o order by o.oid') as $row) {
            $key = $names[$row['oid']] ?? null;
            if ($key === null) {
                continue;
            }
            if (str_starts_with($row['polname'], self::OWN)) {
                $this->state[$row['oid']]['policies'][$row['polname']] = preg_match("/'(\\{.*?\\})'/", $row['qual'] ?? $row['chk'] ?? '', $m) ? $m[1] : '';

                continue;
            }
            $roles = [];
            $texts = [];
            foreach (['using' => $row['qual'], 'check' => $row['chk']] as $part => $text) {
                [$found, $texts[$part]] = $text === null ? [null, null] : self::plain($text);
                $roles = $found ?? $roles;
            }
            $catalog->policies[$key][] = ['name' => $row['polname'], 'action' => ['*' => 'all', 'r' => 'select', 'a' => 'insert', 'w' => 'update', 'd' => 'delete'][$row['cmd']], 'roles' => $roles, 'permissive' => (bool) $row['polpermissive']] + $texts + ['off' => null];
        }
    }

    // ------------------------------------------------------------------ closing

    /**
     * Brings what stands around the tables in line with the catalog that fill() just made: they are
     * closed, the roles have their rights, and what is announced is announced.
     *
     * @return bool whether something had to change
     */
    public function close(Catalog $catalog): bool
    {
        $do = [];
        foreach ($this->state as $state) {
            $key = $state['key'];
            $table = $catalog->tables[$key];
            $name = Db::quote($table['schema']).'.'.Db::quote($table['name']);
            if (! $state['table']) {
                continue;
            }
            if (! $state['mine']) {
                // Somebody else's table cannot be closed, so nobody gets to it through the APIs
                $catalog->grants[$key] = $catalog->columnGrants[$key] = [];

                continue;
            }
            if (! $state['closed']) {
                $do[] = "alter table {$name} enable row level security, force row level security";
            }
            $wanted = [self::OWN.'owner' => ''];
            foreach (Catalog::TABLE_RIGHTS as $right) {
                $may = array_values(array_filter(['anon', 'authenticated'], fn ($role) => $catalog->isGranted($key, $role, $right) || ($catalog->columnGrants[$key][$role][$right] ?? []) !== []));
                if (count($may) < 2) {
                    $wanted[self::OWN.$right] = Values::arrayText($may);
                }
            }
            foreach (array_diff_assoc($state['policies'], $wanted) as $policy => $roles) {
                $do[] = 'drop policy '.Db::quote($policy)." on {$name}";
            }
            foreach (array_diff_assoc($wanted, $state['policies']) as $policy => $roles) {
                $right = substr($policy, strlen(self::OWN));
                $test = $right === 'owner' ? '(select socket.owner())' : '((select socket.owner()) or (select socket.who('.Dump::text($roles).')))';
                $do[] = 'create policy '.Db::quote($policy)." on {$name} ".($right === 'owner' ? "for all using ({$test}) with check ({$test})" : "as restrictive for {$right} ".($right === 'insert' ? 'with check ' : 'using ')."({$test})");
            }
            $trigger = self::OWN.'changes';
            $watched = in_array($key, $catalog->publication, true);
            $keys = array_map(strval(...), Catalog::key($table) === ['ctid'] ? array_keys($table['columns']) : Catalog::key($table));
            if (($state['triggers'][$trigger] ?? null) !== ($watched ? $keys : null)) {
                if (isset($state['triggers'][$trigger])) {
                    $do[] = 'drop trigger '.Db::quote($trigger)." on {$name}";
                }
                if ($watched) {
                    $do[] = 'create trigger '.Db::quote($trigger)." after insert or update or delete on {$name} for each row execute function socket.announce(".implode(', ', array_map(Dump::text(...), $keys)).')';
                }
            }
        }
        foreach ($catalog->functions as $key => $list) {
            foreach ($list as $index => $function) {
                if ($function['definer'] !== $function['marked']) {
                    $do[] = 'alter routine '.Dump::name($function['schema'], $function['name']).'('.self::inputs($function).') '.($function['definer'] ? "set application_name = '".self::DEFINER."'" : 'reset application_name');
                }
                unset($catalog->functions[$key][$index]['marked']);
            }
        }
        foreach ($do as $sql) {
            $this->db->raw($sql);
        }

        return $do !== [];
    }

    /** What a script may not touch, as one word to compare */
    public function kept(): string
    {
        $schemas = implode(', ', array_map(fn ($name) => "'{$name}'", self::KEPT));

        return (string) $this->db->value("select md5(coalesce((select string_agg(n.nspname || '.' || c.relname || '.' || a.attname || format_type(a.atttypid, a.atttypmod) || a.attnotnull, ',' order by c.oid, a.attnum) from pg_attribute as a join pg_class as c on c.oid = a.attrelid join pg_namespace as n on n.oid = c.relnamespace
            where n.nspname in ({$schemas}) and a.attnum > 0 and c.relkind in ('r', 'v')), '')
            || coalesce((select string_agg(md5(p.prosrc || p.proname || coalesce(p.proconfig::text, '')), ',' order by p.oid) from pg_proc as p join pg_namespace as n on n.oid = p.pronamespace where n.nspname in ({$schemas})), ''))");
    }

    /** The functions that policies and scripts call. They are written again with every new version. @param bool $tables whether Socket's tables are there already */
    public function helpers(bool $tables): void
    {
        $parts = explode('-- After the tables', \Socket\Core\Support\Resource::text('postgres.sql'), 2);
        foreach (\Socket\Core\Sql\Lexer::statements($parts[$tables ? 1 : 0]) as $sql) {
            $this->db->raw($sql);
        }
        try {
            $tables || $this->db->transaction(fn () => $this->db->raw('create extension if not exists pgcrypto with schema extensions'));
        } catch (DbError) {
            // Only the vault needs it, and says so
        }
        if (! $tables && ! $this->db->value("select count(*) from pg_publication where pubname = 'supabase_realtime'")) {
            try {
                $this->db->transaction(fn () => $this->db->raw('create publication supabase_realtime'));
            } catch (DbError $error) {
                throw new DbError('The database user may not create a publication, which Live updates need: '.$error->getMessage(), $error->sqlstate, previous: $error);
            }
        }
    }

    /** Removes a project's own schemas and everything in them */
    public function remove(\Socket\Core\Project $project): void
    {
        $this->db->run('drop publication if exists supabase_realtime');
        foreach ([...array_diff($project->catalog()->ownSchemas(), ['public', 'extensions']), ...self::KEPT, 'supabase_migrations', ...(empty($project->catalog()->extensions['pgmq']['stands_in']) ? [] : ['pgmq'])] as $schema) {
            $this->db->run('drop schema if exists '.Db::quote($schema).' cascade');
        }
        // The schema "public" may belong to somebody else
        foreach ($project->catalog()->tables as $table) {
            if ($table['schema'] === 'public') {
                $this->db->run('drop '.($table['kind'] === 'table' ? 'table' : (empty($table['materialized']) ? 'view' : 'materialized view')).' if exists '.Dump::name('public', $table['name']).' cascade');
            }
        }
        // By what the catalog of Postgres says, since these can come from an extension too
        foreach ($this->db->column("select 'drop routine if exists ' || o.oid::regprocedure || ' cascade' from pg_proc as o join pg_namespace as n on n.oid = o.pronamespace where n.nspname = 'public' and pg_has_role(o.proowner, 'member') and ".self::NO_EXTENSION."
            union all select 'drop sequence if exists ' || o.oid::regclass || ' cascade' from pg_class as o join pg_namespace as n on n.oid = o.relnamespace where n.nspname = 'public' and o.relkind = 'S' and pg_has_role(o.relowner, 'member') and ".self::NO_EXTENSION."
            union all select 'drop type if exists ' || o.oid::regtype || ' cascade' from pg_type as o join pg_namespace as n on n.oid = o.typnamespace left join pg_class as r on r.oid = o.typrelid
                where n.nspname = 'public' and (o.typtype in ('e', 'd') or (o.typtype = 'c' and r.relkind = 'c')) and pg_has_role(o.typowner, 'member') and ".self::NO_EXTENSION) as $drop) {
            $this->db->raw($drop);
        }
    }
}
