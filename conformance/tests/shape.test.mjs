// Who sees what stays the same when a project moves: views and whose rights they look with, row
// rules, rights on columns, on functions and on what is made later. A view that loses a word on
// the way shows every row to everybody, so each kind is asked before and after.
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { offers, requires } from '../src/capabilities.mjs'
import { call, createUser, deleteUser } from '../src/clients.mjs'
import { anonKey, serviceKey } from '../src/env.mjs'

const admin = (path, options = {}) => call(`/socket/v1/admin${path}`, { key: serviceKey, ...options })
const apply = async (sql) => {
  const done = await admin('/schema/apply', { method: 'POST', body: { sql } })
  expect(done.status, done.text).toBe(200)
}
const fixture = (name) => readFile(new URL(`../fixture/shape/${name}`, import.meta.url), 'utf8')

const limited = ['v_true', 'v_on', 'v_one', 'v_bare', 'v_barrier', 'v_check', 'v_over']
const open = ['v_plain', 'v_off', 'v_over_inv']
const rows = `insert into conf_shape.closed values (1, 'a'), (2, 'b'), (3, 'c');
  insert into conf_shape.cols values (1, 's', 'h'); insert into conf_shape.forced values (1); insert into conf_shape.open_one values (1);`
// Made after the move, so it has the rights that later tables get
const later = `create table conf_shape.later (id int primary key); alter table conf_shape.later enable row level security; insert into conf_shape.later values (1);
  create policy "all" on conf_shape.later for select using (true);`

/** What a visitor and somebody signed in see, as "0 1": the number of rows, or the code of the refusal */
let person
const questions = {
  ...Object.fromEntries(['closed', ...limited, ...open, 'm_all', 'forced', 'open_one', 'later'].map((name) => [name, `select count(*) from conf_shape.${name}`])),
  seen: 'select count(seen) from conf_shape.cols', hidden: 'select count(hidden) from conf_shape.cols',
  f_definer: 'select conf_shape.f_definer()', f_invoker: 'select conf_shape.f_invoker()', f_shut: 'select conf_shape.f_shut()',
}
async function see() {
  const answers = {}
  for (const [name, q] of Object.entries(questions)) {
    const one = async (token) => (await call('/rest/v1/rpc/conf_shape_ask', { method: 'POST', key: anonKey, ...(token ? { token } : {}), body: { q } })).json
    answers[name] = `${await one()} ${await one(person.session.access_token)}`
  }
  return answers
}
/** Who may read a table or view, as the file says it */
const readers = (files, name) => [...files['schema/postgres.sql'].matchAll(new RegExp(`grant ([^;]*)\\bon (?:table )?conf_shape\\.${name} to (\\w+)`, 'gi'))].filter((found) => /select|all/i.test(found[1]) && found[2] !== 'service_role').map((found) => found[2])
const clean = () => apply('drop schema if exists conf_shape cascade')
const bundle = async () => (await admin('/export?schemas=conf_shape')).json
const bring = async (sql, edition) => {
  await clean()
  const files = { 'socket.toml': `format = 1\n\n[source]\nedition = "${edition}"\nengine = "postgres"\n`, 'schema/tables.json': JSON.stringify({ schemas: ['conf_shape'], enums: [], tables: [] }), 'schema/postgres.sql': sql }
  const done = await admin('/import', { method: 'POST', body: { format: 1, files } })
  expect(done.status, done.text).toBe(200)
  return done.json
}
const fill = async () => {
  await apply(rows)
  await apply('refresh materialized view conf_shape.m_all')
  await apply(later)
}

describe('what a move keeps', () => {
  let before, kept
  beforeAll(async () => {
    if (!(await offers('admin.import')) || !(await offers('admin.export')) || !(await offers('database.sql_functions'))) return
    person = await createUser('shape')
    await apply(`create or replace function public.conf_shape_ask(q text) returns text language plpgsql as $$ declare n text; begin execute q into n; return n; exception when others then return sqlstate; end $$;`)
    await clean()
    await apply(await fixture('made.sql'))
    kept = await bundle()
    await fill()
    before = await see()
  })
  afterAll(async () => {
    if (!person) return
    await clean()
    await apply('drop function if exists public.conf_shape_ask(text)')
    await deleteUser(person.id)
  })
  const ready = (context) => requires(context, 'admin.import', 'admin.export', 'database.sql_functions')

  test('a view that looks with the rights of its reader shows only what its reader may see', async (context) => {
    await ready(context)
    expect(before.closed).toBe('0 1')
    for (const name of limited) expect(before[name], name).toBe('0 1')
    // Of the others an install may show all, or only what the reader may see
    for (const name of open) expect(['3 3', '0 1'], name).toContain(before[name])
  })

  test('the file says it for every such view', async (context) => {
    await ready(context)
    const sql = kept.files['schema/postgres.sql']
    for (const name of limited) {
      if (name === 'v_over') continue // it stands on one that says it
      const said = new RegExp(`create (?:or replace )?view conf_shape\\.${name}\\s+with \\(([^)]*)\\)`, 'i').exec(sql)
      expect(said?.[1], name).toMatch(/security_invoker\s*=\s*'?(?:true|on|yes|1)'?/i)
    }
    // And for one that this install doesn't open either, or it would open in another one
    for (const name of open.filter((name) => before[name] === '0 1')) {
      expect(new RegExp(`view conf_shape\\.${name}\\s+with \\([^)]*security_invoker\\s*=\\s*true`, 'i').test(sql), name).toBe(true)
    }
    // A materialized view shows all of it to whoever may read it. So one that didn't here goes out closed.
    expect(readers(kept.files, 'm_all').length > 0).toBe(before.m_all !== '0 1')
  })

  test('on the way out and back in, nobody sees more, and what was open stays open', async (context) => {
    await ready(context)
    await clean()
    const back = await admin('/import', { method: 'POST', body: kept })
    expect(back.status, back.text).toBe(200)
    await fill()
    const after = await see()
    // An install where a materialized view looks with its reader's rights closes it on the way, and says so
    if (before.m_all === '0 1') {
      expect(back.json.closed_views).toContain('conf_shape.m_all')
    }
    expect({ ...after, m_all: null }).toEqual({ ...before, m_all: null })
  })

  // A folder from the edition for shared hosting: its views and materialized views look with the reader's rights
  test('a folder from the other edition opens nothing', async (context) => {
    await ready(context)
    await bring(await fixture('from-shared-hosting.sql'), 'php')
    await fill()
    const after = await see()
    for (const name of ['closed', ...limited, ...open]) expect(after[name], name).toBe('0 1')
    expect(readers((await bundle()).files, 'm_all')).toEqual([])
    expect(after.open_one).toBe('0 0')
    expect(after.later).toBe(before.later)
  })

  // A folder from the full edition: a view without the word shows every row there
  test('a folder from the full edition opens nothing, and a view that shows less here is named', async (context) => {
    await ready(context)
    const answer = await bring(await fixture('from-full.sql'), 'full')
    await fill()
    const after = await see()
    for (const name of ['closed', ...limited]) expect(after[name], name).toBe('0 1')
    for (const name of [...open, 'm_all']) {
      expect(['3 3', '0 1'], name).toContain(after[name])
      if (after[name] === '0 1') expect(answer.closed_views, name).toContain(`conf_shape.${name}`)
    }
    expect(after.f_definer).toBe('3 3')
    expect(after.f_invoker).toBe('0 1')
  })

  test('a table in parts moves as one table, with its rows once and its links', async (context) => {
    await requires(context, 'admin.import', 'admin.export', 'admin.rows')
    await clean()
    const made = await admin('/schema/apply', { method: 'POST', body: { sql: `create schema conf_shape;
      create table conf_shape.sales (id int not null, day date not null, primary key (id, day)) partition by range (day);
      create table conf_shape.sales_old partition of conf_shape.sales for values from (minvalue) to ('2026-01-01');
      create table conf_shape.sales_new partition of conf_shape.sales default;
      create table conf_shape.lines (sale int, day date, line int primary key, constraint lines_sale_fkey foreign key (sale, day) references conf_shape.sales (id, day));
      insert into conf_shape.sales values (1, '2025-05-05'), (2, '2026-05-05'); insert into conf_shape.lines values (1, '2025-05-05', 1), (2, '2026-05-05', 2);` } })
    if (made.status !== 200) return context.skip(`not offered: tables in parts (${made.json?.message})`)
    const { files } = (await admin('/export?schemas=conf_shape&seed=true')).json
    const { tables } = JSON.parse(files['schema/tables.json'])
    expect(tables.map((table) => [table.name, table.part_of])).toEqual([['lines', undefined], ['sales', undefined], ['sales_new', 'conf_shape.sales'], ['sales_old', 'conf_shape.sales']])
    expect(tables[0].foreign_keys.map((key) => [key.name, key.references.table])).toEqual([['lines_sale_fkey', 'sales']])
    expect(Object.keys(files).filter((path) => path.startsWith('seed/')).sort()).toEqual(['seed/conf_shape.lines.ndjson', 'seed/conf_shape.sales.ndjson'])

    await clean()
    const back = await admin('/import', { method: 'POST', body: { format: 1, files } })
    expect(back.status, back.text).toBe(200)
    expect((await admin('/rows?table=conf_shape.sales')).json.rows.map((row) => row.id)).toEqual([1, 2])
    expect((await admin('/rows?table=conf_shape.sales_old')).json.rows.map((row) => row.id)).toEqual([1])
    const loose = await admin('/rows', { method: 'POST', body: { table: 'conf_shape.lines', rows: [{ sale: 9, day: '2026-01-01', line: 9 }] } })
    expect(loose.status, loose.text).toBeGreaterThan(399)
    expect(loose.text).toContain('23503')
  })
})
