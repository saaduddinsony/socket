// Notebooks: pages of queries, charts and notes that people run again
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'
import { model } from './model.mjs'

const at = '/api/platform/projects/default/notebooks'
const org = '/api/platform/organizations/default/members/invitations'
let ai, socket, boss
const ok = ({ status, json, text }) => (assert.ok(status < 300, `${status} ${text}`), json)
const refused = async (asked, status, why) => {
  const reply = await asked
  assert.equal(reply.status, status, reply.text)
  assert.match(reply.json.message, why)
}
const call = (method, path = '', body, who = boss) => who.as(method, `${at}${path}`, body === undefined ? {} : { body })
const run = (sql, more = {}) => call('POST', '/run', { sql, ...more })
const cells = [
  { id: 'a', type: 'markdown', source: 'New people per day. "Quoted" and ünïcode 🙂' },
  { id: 'b', type: 'sql', title: 'Per day', source: 'select 1 as day', view: 'chart', chart: { type: 'bar', x: 'day', y: ['day'], stacked: true }, surprise: 1 },
]

before(async () => {
  ai = await model()
  socket = await start()
  boss = await socket.signIn()
  ok(await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: "create table public.people (id int primary key, name text, born date, more jsonb); insert into people values (1, 'Ann', '1990-01-02', '{\"a\": [1]}'), (2, 'Bob', null, null)" } }))
})
after(() => {
  ai.close()
  socket.stop()
})

test('a notebook is kept as it was written, and a save never covers somebody else\'s', async () => {
  assert.deepEqual(ok(await call('GET')), [])
  const made = ok(await call('POST', '', { name: ' Sign-ups ', description: 'Mondays', cells }))
  const { surprise, ...clean } = cells[1]
  assert.deepEqual([made.name, made.description, made.version, made.cells], ['Sign-ups', 'Mondays', 1, [cells[0], clean]])
  assert.match(made.created_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  const saved = ok(await call('PATCH', `/${made.id}`, { version: 1, cells: [cells[0]] }))
  assert.deepEqual([saved.version, saved.name, saved.cells.length], [2, 'Sign-ups', 1])
  await refused(call('PATCH', `/${made.id}`, { version: 1, name: 'Mine' }), 409, /changed somewhere else/)
  await refused(call('PATCH', `/${made.id}`, { name: 'Mine' }), 400, /version/)
  assert.equal(ok(await call('GET', `/${made.id}`)).name, 'Sign-ups')
  await new Promise((done) => setTimeout(done, 20))
  const second = ok(await call('POST', '', { name: 'Second' }))
  assert.deepEqual(ok(await call('GET')).map((one) => [one.name, one.cell_count, one.cells]), [['Second', 0, undefined], ['Sign-ups', 1, undefined]])
  ok(await call('DELETE', `/${second.id}`))
  await refused(call('DELETE', `/${second.id}`), 404, /not found/)
  await refused(call('GET', `/${second.id}`), 404, /not found/)
  await refused(call('GET', '/nonsense'), 404, /not found/)
})

test('what is not a notebook is refused', async () => {
  for (const [body, why] of [
    [{}, /Give the notebook a name/], [{ name: ' ' }, /Give the notebook a name/], [{ name: 'x'.repeat(121) }, /under 120/], [{ name: 'x', description: 'x'.repeat(501) }, /under 500/],
    [{ name: 'x', cells: [cells[0], cells[0]] }, /same id/], [{ name: 'x', cells: Array.from({ length: 201 }, (_, i) => ({ id: `${i}`, type: 'markdown', source: '' })) }, /at most 200/],
    [{ name: 'x', cells: [{ id: 'a', type: 'php', source: '' }] }, /not valid/], [{ name: 'x', cells: [{ ...cells[1], chart: { type: 'pie', x: 'a', y: [] } }] }, /not valid/], [{ name: 'x', cells: 'all' }, /not valid/],
  ]) await refused(call('POST', '', body), 400, why)
  await refused(call('POST', '', { name: 'x', cells: Array.from({ length: 6 }, (_, i) => ({ id: `${i}`, type: 'markdown', source: 'x'.repeat(190_000) })) }), 413, /1 MB/)
})

test('a query only reads, unless it is allowed to change things', async () => {
  const answer = ok(await run('select * from people order by id;'))
  assert.deepEqual([answer.rows, answer.truncated], [[{ id: 1, name: 'Ann', born: '1990-01-02', more: { a: [1] } }, { id: 2, name: 'Bob', born: null, more: null }], false])
  assert.equal(typeof answer.duration_ms, 'number')
  for (const sql of ["update people set name = 'x'", 'delete from people', 'create table more (id int)', 'drop table people', "select 1; insert into people (id) values (9)"]) {
    const reply = await run(sql)
    assert.equal(reply.status, 400, `${sql}: ${reply.text}`)
    assert.match(reply.json.formattedError, /^ERROR: {2}\w{5}: /)
  }
  assert.deepEqual(ok(await run('select name from people order by id')).rows, [{ name: 'Ann' }, { name: 'Bob' }])
  ok(await run("update people set name = 'Eve' where id = 2", { allow_changes: true }))
  assert.deepEqual(ok(await run('select name from people order by id')).rows, [{ name: 'Ann' }, { name: 'Eve' }])
  await refused(run('  '), 400, /empty/)
  await refused(run('select * from nobody'), 400, /nobody/)
  const many = ok(await run('select n from generate_series(1, 2500) as n'))
  assert.deepEqual([many.rows.length, many.truncated], [1000, true])
  const all = ok(await run('with a as (select n from generate_series(1, 1500) as n) select * from a'))
  assert.deepEqual([all.rows.length, all.truncated], [1000, true])
})

test('a question becomes cells, and no rows are sent', async () => {
  assert.deepEqual(ok(await call('GET', '/ask')), { available: false })
  await refused(call('POST', '/ask', { question: 'How many?' }), 503, /no key/)
  ok(await boss.as('POST', '/api/platform/project-api/default/ai-provider-keys', { body: { provider: 'anthropic', api_key: 'good-anthropic' } }))
  assert.deepEqual(ok(await call('GET', '/ask')), { available: true })
  ai.script = () => [{ text: JSON.stringify({ cells: [{ type: 'sql', title: 'People', source: 'select count(*) as people from public.people', chart: { type: 'bar', x: 'people', y: ['people', 'a', 'b', 'c'] } }, { type: 'markdown', title: null, source: 'A note', chart: null }, { type: 'sql', title: '', source: ' ', chart: null }] }) }]
  const { cells: made } = ok(await call('POST', '/ask', { question: 'How many people?', cells: [cells[0]] }))
  assert.deepEqual(made.map(({ id, ...one }) => one), [{ type: 'sql', source: 'select count(*) as people from public.people', title: 'People', view: 'chart', chart: { type: 'bar', x: 'people', y: ['people', 'a', 'b'] } }, { type: 'markdown', source: 'A note' }])
  const sent = JSON.stringify(ai.seen.at(-1).body)
  assert.ok(sent.includes('public.people(id ') && sent.includes('How many people?') && sent.includes('New people per day'))
  assert.ok(!sent.includes('Ann') && !sent.includes('Eve'))
  const { cells: one } = ok(await call('POST', '/ask', { question: 'Make it shorter', cells, cell_id: 'b' }))
  assert.equal(one.length, 1)
  assert.ok(JSON.stringify(ai.seen.at(-1).body).includes('cell_to_change'))
  await refused(call('POST', '/ask', { question: 'x', cells, cell_id: 'z' }), 400, /not in the notebook/)
  await refused(call('POST', '/ask', { question: ' ' }), 400, /Type a question/)
  ai.script = () => [{ text: 'I cannot do that' }]
  await refused(call('POST', '/ask', { question: 'How many people?' }), 502, /usable answer/)
})

test('members who may only look have no notebooks', async () => {
  const join = async (name, role_id) => {
    const { token } = ok(await boss.as('POST', org, { body: { email: `${name}@example.com`, role_id } }))
    ok(await socket.send('POST', `${org}/${token}`, { body: { username: name, password: 'a-long-password' } }))
    return socket.signIn(name, 'a-long-password')
  }
  const reader = await join('reader', 4)
  for (const [method, path, body] of [['GET'], ['POST', '', { name: 'x' }], ['POST', '/run', { sql: 'select 1' }], ['GET', '/ask']]) assert.equal((await call(method, path, body, reader)).status, 403, `${method} ${path}`)
  const dev = await join('dev', 3)
  assert.equal(ok(await call('GET', '', undefined, dev)).length, 1)
  assert.equal((await socket.send('GET', at)).status, 401)
})
