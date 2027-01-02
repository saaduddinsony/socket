// A real-sized project that moves: tables in parts, keys that are checked late, numbers as they were
// written, and nested reads that name their link.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mysql, start } from './harness.mjs'

let socket
const admin = (method, path, body) => socket.send(method, `/socket/v1/admin${path}`, { headers: socket.service, body, raw: typeof body === 'string' })
const apply = async (sql) => {
  const done = await admin('POST', '/schema/apply', { sql })
  assert.equal(done.status, 200, done.text)
}
const quiet = async (table, rows, more = '') => {
  const done = await admin('POST', '/rows', `{"quiet":true,"table":"${table}","rows":${rows}${more}}`)
  assert.equal(done.status, 200, done.text)
  return done.json
}

before(async () => {
  socket = await start()
})
after(() => socket.stop())

const parts = `create table public.sales (id bigint not null, day date not null, what text, primary key (id, day)) partition by range (day);
  create table public.sales_old partition of public.sales for values from (minvalue) to ('2026-01-01');
  create table public.sales_new partition of public.sales for values from ('2026-01-01') to (maxvalue);
  create table public.lines (sale bigint not null, day date not null, line int not null, primary key (sale, day, line), constraint lines_sale_fkey foreign key (sale, day) references public.sales (id, day) on delete cascade);
  create function public.seen() returns trigger language plpgsql as $$ begin return new; end $$;
  create trigger seen after insert on public.sales for each row execute function public.seen();
  create policy everyone on public.sales for select using (true); create policy everyone on public.lines for select using (true);`

test('a table in parts is read and filled as one table', { skip: mysql && 'this database has no tables in parts' }, async () => {
  await apply(parts)
  assert.deepEqual((await quiet('public.sales', '[{"id":1,"day":"2025-05-05","what":"a"},{"id":2,"day":"2026-05-05","what":"b"}]')).parts[0].silenced, ['seen'])
  await quiet('public.lines', '[{"sale":1,"day":"2025-05-05","line":1},{"sale":2,"day":"2026-05-05","line":1}]')

  const read = (path) => socket.send('GET', `/rest/v1/${path}`, { headers: socket.anon })
  assert.deepEqual((await read('sales?select=what,lines(line)&order=id')).json, [{ what: 'a', lines: [{ line: 1 }] }, { what: 'b', lines: [{ line: 1 }] }])
  const part = await read('sales_old')
  assert.deepEqual([part.status, part.json.code], [404, 'PGRST205'], 'a part does not answer on its own')
  assert.equal((await admin('GET', '/rows?table=public.sales')).json.rows.length, 2)
})

test('rows that are there already are passed over, also where a key is checked late', async () => {
  await apply(`create table public.places (id int primary key, place int, constraint one_place unique (place)${mysql ? '' : ' deferrable initially deferred'})`)
  assert.equal((await quiet('public.places', '[{"id":1,"place":1},{"id":2,"place":2}]')).inserted, 2)
  const again = await quiet('public.places', '[{"id":1,"place":1},{"id":3,"place":3},{"id":4,"place":2},{"id":5,"place":null}]', ',"on_conflict":"skip"')
  assert.deepEqual([again.inserted, again.skipped], [2, 2])
  assert.deepEqual((await admin('GET', '/rows?table=public.places')).json.rows.map((row) => row.id), [1, 2, 3, 5])
})

test('numbers stay as they were written, in rows and in what is kept about people', async () => {
  await apply('create table public.figures (id int primary key, d double precision, r real, j jsonb, t text, whole int)')
  const sent = '{"id":1,"d":0.30000000000000004,"r":0.33333334,"j":{"a":12345678901234567891,"b":[1.5,9007199254740993]},"t":"x","whole":5}'
  await quiet('public.figures', `[${sent},{"id":2,"d":1.7976931348623157e308,"r":1.1754944e-38,"j":null,"t":1.10,"whole":null}]`)
  const { text } = await admin('GET', '/rows?table=public.figures')
  for (const part of ['0.30000000000000004', '0.33333334', '12345678901234567891', '9007199254740993', '1.7976931348623157e+308', '1.1754944e-38', '"t":"1.10"', '"whole":5}']) assert.ok(text.includes(part), `${part} in ${text}`)

  // The same inside lists. A char without a size holds any text, and that is how a dump writes a default
  await apply("create table public.lists (id int primary key, n numeric[], d double precision[], b bigint[], color char(7) not null default '#000000'::bpchar)")
  await quiet('public.lists', '[{"id":1,"n":[12345678901234567891,1.5,null],"d":[0.30000000000000004],"b":[9007199254740993]}]')
  const lists = (await admin('GET', '/rows?table=public.lists')).text.replaceAll(' ', '')
  for (const part of ['"n":[12345678901234567891,1.5,null]', '"d":[0.30000000000000004]', '"b":[9007199254740993]', '"color":"#000000"']) assert.ok(lists.includes(part), `${part} in ${lists}`)

  const id = '00000000-0000-4000-8000-000000000001'
  const came = await admin('POST', '/users', `{"quiet":true,"users":[{"id":"${id}","email":"n@example.com","raw_user_meta_data":{"n":12345678901234567891}}]}`)
  assert.deepEqual([came.json.imported, came.json.silenced], [1, []], came.text)
  assert.match((await admin('GET', '/users')).text, /"n": ?12345678901234567891[,}]/)
  // Something else about them changes, and the number stays
  await socket.send('PUT', `/auth/v1/admin/users/${id}`, { headers: socket.service, body: { user_metadata: { city: 'Oslo' } } })
  const now = (await admin('GET', '/users')).text
  assert.match(now, /"n": ?12345678901234567891[,}]/)
  assert.match(now, /Oslo/)
})

test('a nested read that names its link is not in doubt', async () => {
  await apply(`create table public.plans (id int primary key, name text);
    create table public.steps (id int primary key, plan int constraint steps_plan_fkey references public.plans (id), above int constraint steps_above_fkey references public.steps (id), name text);
    insert into public.plans values (1, 'one'); insert into public.steps values (1, 1, null, 'a'), (2, 1, 1, 'b');`)
  const read = (path) => socket.send('GET', `/rest/v1/${path}`, { headers: socket.service })
  const found = await read('plans?select=name,steps!steps_plan_fkey(name)&steps.order=id')
  assert.deepEqual(found.json, [{ name: 'one', steps: [{ name: 'a' }, { name: 'b' }] }], found.text)
})

test('many rights in one script are written in a moment', async () => {
  const names = Array.from({ length: 60 }, (_, n) => `many_${n}`)
  const began = Date.now()
  await apply(names.map((name) => `create table public.${name} (id int primary key, a text);`).join('\n') + names.map((name) => `revoke all on public.${name} from anon; grant select on public.${name} to anon; grant insert (a), update (a) on public.${name} to authenticated;`).join('\n'))
  assert.ok(Date.now() - began < 20_000, `${Date.now() - began} ms`)
  const ask = (method, body, role = 'anon') => socket.send(method, '/rest/v1/many_59', { headers: role === 'anon' ? socket.anon : socket.service, body })
  assert.equal((await ask('GET')).status, 200)
  assert.equal((await ask('POST', { id: 1, a: 'x' })).json.code, '42501')
})
