// Rows and users that move in from another install, without waking the triggers that people wrote.
//
// What a trigger does when a row is made, it did on the other install. Here it would do it a second
// time. So the caller can ask for quiet, and then a page goes in like this, all of it in one
// transaction:
//
// 1. Rows with a link to a row that is neither here nor on the page stay out. They are named in
//    the answer, and the caller sends them again later. Rows that point at each other go in
//    together when they are on one page, also when they are in different tables.
// 2. The rest is written. Only this session has its triggers off, so what others write at the
//    same moment wakes them as always.
// 3. Postgres's own check of links is off in this session too. So every link of what was written
//    is looked up again, the rows it leads to are held until the end, and one that leads nowhere
//    undoes the page.
//
// A link that leads nowhere is therefore never in the database, not even between two pages.

import {
  BundleError,
  quoteIdent,
  quoteLiteral,
  syncSequencesSql,
  writableColumns,
  type BundleTable,
} from './bundle'

export type QuietPart = { table: BundleTable; rows: Record<string, unknown>[] }

export type QuietAnswer = {
  inserted: number[]
  skipped: number[]
  waiting: { part: number; row: number; link: string; to: string }[]
  silenced: string[][]
}

/** The triggers that somebody wrote and that run when a row is made in this table, or in a part of it */
export const silencedSql = (...tables: string[]) => `(select coalesce(jsonb_agg(distinct t.tgname::text), '[]'::jsonb) from pg_trigger t
    where t.tgrelid in (select unnest(array[${tables.map((name) => `${quoteLiteral(name)}::regclass`).join(', ')}])
      union select tree.relid from unnest(array[${tables.map((name) => `${quoteLiteral(name)}::regclass`).join(', ')}]) p cross join lateral pg_partition_tree(p) tree)
    and not t.tgisinternal and t.tgtype & 4 <> 0 and t.tgenabled in ('O', 'A'))`

const NUMBER = '"socket:n"'
const page = (index: number) => `socket_page_${index + 1}`
const arrived = (index: number) => `socket_in_${index + 1}`
const nameOf = (table: BundleTable) => `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`

/** Triggers that run in every session have to be switched off in the table, for as long as the page takes */
const WAIT_FOR_A_TABLE = '3s'

const LINKS = `create temporary table socket_links on commit drop as
  select p.part::int as part, c.conname::text as name, c.confrelid::regclass::text as target,
    (select format('%s.%s', o.nspname, r.relname) from pg_class r join pg_namespace o on o.oid = r.relnamespace where r.oid = c.confrelid) as label,
    coalesce(array_position(pages, c.confrelid::regclass), 0) as page,
    string_agg(format('p.%I', own.attname), ', ' order by k.n) as own,
    string_agg(format('r.%I = p.%I', theirs.attname, own.attname), ' and ' order by k.n) as same,
    case c.confmatchtype when 'f' then format('num_nonnulls(%s) > 0', string_agg(format('p.%I', own.attname), ', '))
      else string_agg(format('p.%I is not null', own.attname), ' and ') end as filled
  from unnest(pages) with ordinality p(id, part)
  join pg_constraint c on c.conrelid = p.id and c.contype = 'f'
  cross join lateral unnest(c.conkey, c.confkey) with ordinality k(own, theirs, n)
  join pg_attribute own on own.attrelid = c.conrelid and own.attnum = k.own
  join pg_attribute theirs on theirs.attrelid = c.confrelid and theirs.attnum = k.theirs
  -- A link to a table in parts is written down once more for each part
  where not exists (select 1 from pg_constraint up where up.oid = c.conparentid and up.conrelid = c.conrelid)
  group by p.part, c.oid, c.conname, c.confrelid, c.confmatchtype;`

/** Takes the rows out that cannot go in yet. One that leaves can take others with it, so this goes round until nobody leaves. */
const KEEP_OUT = `loop
    total := 0;
    for link in select * from pg_temp.socket_links loop
      execute format('with gone as (delete from pg_temp.%I p where %s and not exists (select 1 from %s r where %s)%s returning p.${NUMBER})
        insert into pg_temp.socket_waiting select %s, ${NUMBER}, %L, %L from gone',
        'socket_page_' || link.part, link.filled, link.target, link.same,
        case when link.page > 0 then format(' and not exists (select 1 from pg_temp.%I r where %s)', 'socket_page_' || link.page, link.same) else '' end,
        link.part, link.name, link.label);
      get diagnostics gone = row_count;
      total := total + gone;
    end loop;
    exit when total = 0;
  end loop;`

/**
 * Most triggers stay quiet when the session says that it copies rows. Two things need the slower
 * way, which holds other writers of the table until the page is in: a trigger that somebody set to
 * run always, and a unique key that Postgres checks with a trigger of its own.
 */
const SILENCE = `select array_agg(distinct found.id) into tables from (
    select unnest(pages) as id union select tree.relid from unnest(pages) p cross join lateral pg_partition_tree(p) tree) found;
  slow := exists (select 1 from pg_trigger t where t.tgrelid = any(tables) and not t.tgisinternal and t.tgenabled in ('A', 'R'))
    or exists (select 1 from pg_constraint c where c.conrelid = any(tables) and c.contype in ('p', 'u', 'x') and c.condeferrable);
  if slow then
    create temporary table socket_silenced on commit drop as
      select t.tgrelid::regclass::text as place, t.tgname::text as name, t.tgenabled as state
      from pg_trigger t where t.tgrelid = any(tables) and not t.tgisinternal and t.tgenabled <> 'D';
    for item in select * from pg_temp.socket_silenced loop
      execute format('alter table only %s disable trigger %I', item.place, item.name);
    end loop;
  else
    execute 'set local session_replication_role = replica';
  end if;`

const WAKE = `if slow then
    for item in select * from pg_temp.socket_silenced loop
      execute format('alter table only %s enable %s trigger %I', item.place, case item.state when 'A' then 'always' when 'R' then 'replica' else '' end, item.name);
    end loop;
  else
    execute 'set local session_replication_role = origin';
    for link in select * from pg_temp.socket_links loop
      -- Held like Postgres holds them, so that nobody takes one away before the page is in
      execute format('select count(*) from (select 1 from (select distinct %s from pg_temp.%I p where %s) p join %s r on %s for key share of r) held',
        link.own, 'socket_in_' || link.part, link.filled, link.target, link.same) into gone;
      execute format('select count(*) from pg_temp.%I p where %s and not exists (select 1 from %s r where %s)',
        'socket_in_' || link.part, link.filled, link.target, link.same) into gone;
      if gone > 0 then
        raise exception using errcode = '23503',
          message = format('%s of these rows point at a row of %s that is not there (%s). Nothing of this page was written.', gone, link.label, link.name);
      end if;
    end loop;
  end if;`

/**
 * Postgres can't pass over rows that are there already when a key of the table is looked at only at
 * the end of a transaction. For such a table, this gives the condition that leaves those rows out.
 */
const HERE = `here := array(select (
      select string_agg(format('not exists (select 1 from %s h where %s)', p.id, k.same), ' and ')
      from (select string_agg(format('h.%1$I = p.%1$I', a.attname), ' and ') as same
        from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
        where c.conrelid = p.id and c.contype in ('p', 'u') group by c.oid) k
      where exists (select 1 from pg_constraint c where c.conrelid = p.id and c.contype in ('p', 'u', 'x') and c.condeferrable)
    ) from unnest(pages) with ordinality p(id, n) order by p.n);`

export function quietRowsSql(parts: QuietPart[], onConflict: 'error' | 'skip'): string {
  const sql: string[] = [`set local lock_timeout = '${WAIT_FOR_A_TABLE}';`]
  const writes: string[] = []
  parts.forEach(({ table, rows }, index) => {
    const name = nameOf(table)
    const list = writableColumns(table, rows).map(quoteIdent).join(', ')
    sql.push(
      `create temporary table ${page(index)} on commit drop as
  select (e.n - 1)::int as ${NUMBER}, r.* from jsonb_array_elements(${quoteLiteral(JSON.stringify(rows))}::jsonb) with ordinality e(row, n)
  cross join lateral jsonb_populate_record(null::${name}, e.row) r;`,
      `create temporary table ${arrived(index)} on commit drop as select * from ${name} limit 0;`,
      `analyze pg_temp.${page(index)};`
    )
    writes.push(
      quoteLiteral(
        `came_${index} as (insert into ${name} (${list}) overriding system value select ${list} from pg_temp.${page(index)} p`
      ),
      ...(onConflict === 'skip' ? [`coalesce(' where ' || here[${index + 1}], '')`] : []),
      quoteLiteral(` order by ${NUMBER}`),
      ...(onConflict === 'skip'
        ? [`case when here[${index + 1}] is null then ' on conflict do nothing' else '' end`]
        : []),
      quoteLiteral(
        ` returning *), kept_${index} as (insert into pg_temp.${arrived(index)} select * from came_${index})${index < parts.length - 1 ? ', ' : ''}`
      )
    )
  })
  sql.push(
    'create temporary table socket_waiting (part int, row int, link text, target text) on commit drop;',
    // One statement for all tables, because Postgres checks links when a statement has ended
    `do ${quoteLiteral(`declare
  pages constant regclass[] := array[${parts.map(({ table }) => `${quoteLiteral(nameOf(table))}::regclass`).join(', ')}];
  tables regclass[];
  link record;
  item record;
  slow boolean;
  gone bigint;
  total bigint;
  here text[];
begin
  ${LINKS}
  ${KEEP_OUT}
  ${SILENCE}
  ${onConflict === 'skip' ? HERE : ''}
  execute 'with ' || ${writes.join(' || ')} || ' select 1';
  ${WAKE}
end`)};`
  )
  for (const { table } of parts) sql.push(...syncSequencesSql(table).map((one) => `${one};`))
  const count = (table: string) => `(select count(*) from pg_temp.${table})`
  sql.push(`select jsonb_build_object(
  'inserted', jsonb_build_array(${parts.map((_, index) => count(arrived(index))).join(', ')}),
  'skipped', jsonb_build_array(${parts.map((_, index) => `${count(page(index))} - ${count(arrived(index))}`).join(', ')}),
  'silenced', jsonb_build_array(${parts.map(({ table }) => silencedSql(nameOf(table))).join(', ')}),
  'waiting', coalesce((select jsonb_agg(jsonb_build_object('part', part - 1, 'row', row, 'link', link, 'to', target) order by part, row) from pg_temp.socket_waiting), '[]'::jsonb)
) as answer;`)
  return sql.join('\n')
}

/** Who may not be woken: a trigger on the users that somebody set to run in every session */
export const QUIET_USERS = `do $quiet$
declare loud text;
begin
  select string_agg(format('%I on %s', t.tgname, t.tgrelid::regclass), ', ') into loud from pg_trigger t
    where t.tgrelid in ('auth.users'::regclass, 'auth.identities'::regclass) and not t.tgisinternal and t.tgenabled in ('A', 'R');
  if loud is not null then
    raise exception using errcode = '55000', message = format('These triggers are set to run always, so users cannot arrive quietly: %s', loud);
  end if;
  execute 'set local session_replication_role = replica';
end $quiet$;`

export const assertQuietParts = (parts: QuietPart[]) => {
  const seen = new Set<string>()
  for (const { table } of parts) {
    const name = `${table.schema}.${table.name}`
    if (seen.has(name)) throw new BundleError(`${name} is named twice. Send its rows together.`)
    seen.add(name)
  }
}
