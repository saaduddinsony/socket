// What a condition matches when it is always true, never true or null, and when a list in it is empty.
// A change that goes too far is the worst that can happen here, so each test counts rows before and after.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { db, mysql, start } from './harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const settings = [mysql ? 'mysql' : 'pgsql', db.hostname, db.port || (mysql ? '3306' : '5432'), db.pathname.slice(1), decodeURIComponent(db.username), decodeURIComponent(db.password)]

test('900 statements read and change the rows that they do on a plain Postgres', () => {
  spawnSync('php', [join(here, 'empty.php'), ...settings])
  const { status, stdout, stderr } = spawnSync('php', [join(here, 'conditions', 'check.php'), 'run', ...settings], { encoding: 'utf8' })
  assert.equal(status, 0, (stdout + stderr).slice(-6000))
  assert.match(stdout, /^900 statements, 0 wrong$/m)
})

describe('over the Data API', () => {
  let socket
  const full = { prefer: 'return=representation' }
  const rest = (method, path, body, headers = full) => socket.send(method, `/rest/v1/${path}`, { headers: { ...socket.anon, ...headers }, ...(body === undefined ? {} : { body }) })
  const rows = async () => (await rest('GET', 't?select=id,b&order=id')).json.map(({ id, b }) => `${id}${b ?? '~'}`).join(' ')
  const ALL = '1one 2~ 3x'
  const again = () => socket.sql(`truncate public.c, public.t; insert into public.t values (1, 1, 'one', '{1,2}'), (2, null, null, null), (3, 3, 'x', '{}'); insert into public.c values (1, 1, 'c1'), (2, 1, null), (3, 3, 'c3')`)

  before(async () => {
    socket = await start()
    const made = await socket.sql(`
      create table public.t (id integer primary key, a integer, b text, d integer[]);
      create table public.c (id integer primary key, t_id integer references public.t (id) on delete cascade, n text);
      create policy p on public.t for all using (true) with check (true);
      create policy p on public.c for all using (true) with check (true);
      create function public.gone(ids integer[]) returns setof public.t language sql as $$ delete from public.t where id = any(ids) returning * $$;
      create function public.kept(ids integer[]) returns setof integer language sql as $$ delete from public.t where not (id = any(ids)) returning id $$;
      create function public.marked(ids integer[]) returns void language sql as $$ update public.t set b = 'm' where id = any(ids) $$;
      create function public.picked(ids integer[]) returns setof public.t language sql stable as $$ select * from public.t where id = any(ids) $$;`)
    assert.equal(made.status, 200, made.text)
  })
  after(() => socket.stop())

  // What each filter matches of the rows 1, 2 and 3
  const filters = {
    'id=in.()': [], 'id=not.in.()': [1, 2, 3], 'a=not.in.()': [1, 2, 3], 'a=not.in.(1)': [3], 'or=(id.in.())': [], 'or=(a.eq.1,id.in.())': [1], 'and=(a.eq.1,id.in.())': [], 'not.or=(a.eq.1,id.in.())': [3],
    'not.and=(id.gt.0,id.in.())': [1, 2, 3], 'and=(id.gt.1,id.lt.2)': [], 'id=gt.1&id=lt.2': [], 'a=is.null': [2], 'a=not.is.null': [1, 3], 'a=neq.1': [3], 'a=isdistinct.1': [2, 3], 'a=eq(any).{}': [], 'a=gt(any).{}': [], 'a=eq(all).{}': [1, 2, 3],
    'b=eq.': [], 'b=in.("")': [], 'b=like.*': [1, 3], 'b=not.like.*': [], 'd=ov.{}': [], 'd=not.ov.{}': [1, 3], 'd=cs.{}': [1, 3], 'd=cd.{}': [3], 'id=in.(7,8)': [], 'limit=0': [], 'id=gt.0&limit=0': [], 'offset=9': [],
  }
  for (const [filter, ids] of Object.entries(filters)) {
    test(`${filter} matches ${ids.length} of 3 rows`, async () => {
      await again()
      const of = (answer) => (assert.equal(answer.status, 200, answer.text), answer.json.map(({ id }) => id).sort())
      assert.deepEqual(of(await rest('GET', `t?select=id&${filter}`)), ids)
      assert.equal(await rows(), ALL)
      assert.deepEqual(of(await rest('PATCH', `t?select=id&${filter}`, { b: 'new' })), ids)
      assert.equal(await rows(), [1, 2, 3].map((id, n) => (ids.includes(id) ? `${id}new` : ALL.split(' ')[n])).join(' '))
      await again()
      assert.deepEqual(of(await rest('DELETE', `t?select=id&${filter}`)), ids)
      assert.equal(await rows(), ALL.split(' ').filter((_, n) => !ids.includes(n + 1)).join(' '))
    })
  }

  test('a filter that cannot be read changes nothing', async () => {
    await again()
    for (const filter of ['or=()', 'and=()', 'not.or=()', 'or=(and())', 'or=(a.eq.1,and())', 'or=', 'id=eq.', 'id=in.(1', 'id=in.(null)', 'a=eq.null', 'a=neq.null', 'nothing=eq.1', 'id=nothing.1', 'id=', 'limit=x', 'c.id=eq.1']) {
      for (const [method, body] of [['PATCH', { b: 'new' }], ['DELETE']]) {
        const { status, text } = await rest(method, `t?${filter}`, body)
        assert.ok(status >= 400 && status < 500, `${method} ${filter}: ${status} ${text}`)
      }
    }
    assert.equal(await rows(), ALL)
  })

  test('writing no rows, and rows that are there already', async () => {
    await again()
    const upsert = { prefer: 'return=representation,resolution=merge-duplicates' }
    assert.deepEqual((await rest('POST', 't?on_conflict=id', [], upsert)).json, [])
    assert.deepEqual((await rest('PATCH', 't?id=in.(1,2)', {})).json, [])
    assert.equal(await rows(), ALL)
    assert.deepEqual((await rest('POST', 't?select=id&on_conflict=id', [{ id: 3, b: 'y' }, { id: 4, b: 'z' }], upsert)).json, [{ id: 3 }, { id: 4 }])
    assert.equal(await rows(), '1one 2~ 3y 4z')
    assert.deepEqual((await rest('POST', 't?select=id&on_conflict=id', [{ id: 1, b: 'no' }, { id: 5, b: 'v' }], { prefer: 'return=representation,resolution=ignore-duplicates' })).json, [{ id: 5 }])
    assert.equal(await rows(), '1one 2~ 3y 4z 5v')
  })

  test('functions with an empty list, and with none', async () => {
    await again()
    const call = async (name, ids, query = '') => (await rest('POST', `rpc/${name}${query}`, { ids })).json
    for (const ids of [[], null]) {
      assert.deepEqual(await call('gone', ids), [])
      assert.deepEqual(await call('picked', ids), [])
      await call('marked', ids)
    }
    assert.deepEqual(await call('kept', null), [])
    assert.deepEqual(await call('picked', [1, 3], '?id=in.()'), [])
    assert.equal(await rows(), ALL)
    assert.deepEqual((await call('gone', [2], '?select=id')).map(({ id }) => id), [2])
    assert.equal(await rows(), '1one 3x')
    assert.equal((await call('kept', [])).length, 2, 'not in an empty list is every row, as in SQL')
    assert.equal(await rows(), '')
  })

  test('related tables', async () => {
    await again()
    const ids = async (query) => (await rest('GET', `t?${query}&order=id`)).json.map((row) => (row.c ? `${row.id}:${row.c.length}` : row.id))
    assert.deepEqual(await ids('select=id,c!inner(id)&c.id=in.()'), [])
    assert.deepEqual(await ids('select=id,c(id)&c.id=in.()'), ['1:0', '2:0', '3:0'])
    assert.deepEqual(await ids('select=id,c(id)&c.limit=0'), ['1:0', '2:0', '3:0'])
    assert.deepEqual(await ids('select=id,c!inner()&c.n=is.null'), [1])
    assert.deepEqual(await ids('select=id,c()&c=is.null'), [2])
    assert.deepEqual(await ids('select=id,c()&c=not.is.null'), [1, 3])
  })

  test('files: an empty list removes nothing', async () => {
    await socket.sql(`create policy files on storage.objects for all to anon using (bucket_id = 'b') with check (bucket_id = 'b')`)
    assert.equal((await socket.send('POST', '/storage/v1/bucket', { headers: socket.service, body: { id: 'b', name: 'b' } })).status, 200)
    for (const name of ['one', 'two', '%', '_']) assert.equal((await socket.send('POST', `/storage/v1/object/b/${encodeURIComponent(name)}.txt`, { headers: { ...socket.anon, 'content-type': 'text/plain' }, body: 'x', raw: true })).status, 200)
    const left = async () => (await socket.send('POST', '/storage/v1/object/list/b', { headers: socket.anon, body: { prefix: '' } })).json.length
    assert.equal(await left(), 4)
    for (const body of [{ prefixes: [] }, { prefixes: [''] }, { prefixes: ['nothing.txt'] }, {}, { prefixes: null }]) {
      const { status, json } = await socket.send('DELETE', '/storage/v1/object/b', { headers: socket.anon, body })
      assert.ok(status >= 400 || json.length === 0, JSON.stringify(json))
      assert.equal(await left(), 4)
    }
    assert.equal((await socket.send('DELETE', '/storage/v1/object/b', { headers: socket.anon, body: { prefixes: ['%.txt'] } })).json.length, 1)
    assert.equal(await left(), 3)
  })
})
