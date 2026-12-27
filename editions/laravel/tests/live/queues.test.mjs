import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, ann
// What the dashboard's switch "expose queues" makes, cut down to what the test calls
const open = `
  create schema if not exists pgmq_public;
  grant usage on schema pgmq_public to anon, authenticated, service_role;
  create or replace function pgmq_public.send(queue_name text, message jsonb, sleep_seconds integer default 0) returns setof bigint language plpgsql set search_path = '' as $$ begin return query select * from pgmq.send(queue_name := queue_name, msg := message, delay := sleep_seconds); end; $$;
  create or replace function pgmq_public.read(queue_name text, sleep_seconds integer, n integer) returns setof pgmq.message_record language plpgsql set search_path = '' as $$ begin return query select * from pgmq.read(queue_name := queue_name, vt := sleep_seconds, qty := n, conditional := '{}'::jsonb); end; $$;
  grant execute on function pgmq.send(text, jsonb, integer) to anon, authenticated;
  grant execute on function pgmq.read(text, integer, integer, jsonb) to anon, authenticated;`
const call = (who, name, body) => socket.send('POST', `/rest/v1/rpc/${name}`, { body, headers: { ...who, 'content-profile': 'pgmq_public' } })

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  ann = await socket.user('ann@example.com')
})
after(() => socket.stop())

describe('message queues', () => {
  test('they are closed until the owner opens them', async () => {
    assert.equal((await socket.sql('create extension if not exists pgmq')).status, 200)
    const query = (sql) => boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: sql } })
    assert.equal((await query("select pgmq.create('jobs'); alter table pgmq.q_jobs enable row level security;")).status, 200)
    assert.equal((await call(socket.anon, 'send', { queue_name: 'jobs', message: {} })).status, 406, 'the schema is not in the API yet')
    assert.equal((await query(open)).status, 200)
    assert.equal((await boss.as('PATCH', '/api/platform/projects/default/config/postgrest', { body: { db_schema: 'public, storage, pgmq_public' } })).status, 200)
    for (const who of [socket.anon, socket.as(ann.jwt)]) assert.ok([401, 403].includes((await call(who, 'send', { queue_name: 'jobs', message: { a: 1 } })).status))
    assert.ok((await call(socket.anon, 'send', { queue_name: 'x" (vt) select 1; drop table pgmq.meta --', message: {} })).status >= 400)
    assert.equal((await query('select * from pgmq.list_queues()')).json.length, 1)
  })

  test('with a policy an app sends, and one worker at a time gets each message', async () => {
    const done = await socket.sql('grant select, insert, update on pgmq.q_jobs to authenticated; create policy "workers" on pgmq.q_jobs to authenticated using (true) with check (true)')
    assert.equal(done.status, 200, done.text)
    for (let n = 1; n <= 6; n++) {
      const sent = await call(socket.as(ann.jwt), 'send', { queue_name: 'jobs', message: { n } })
      assert.equal(sent.status, 200, sent.text)
      assert.equal(typeof sent.json[0], 'number')
    }
    const read = await Promise.all(Array.from({ length: 4 }, () => call(socket.as(ann.jwt), 'read', { queue_name: 'jobs', sleep_seconds: 60, n: 2 })))
    const got = read.flatMap((answer) => answer.json.map((message) => message.message.n))
    assert.equal(new Set(got).size, got.length, `twice handed out: ${got}`)
    // Who comes first is up to the database, so any of the four may go away empty
    assert.deepEqual(Object.keys(read.flatMap((answer) => answer.json)[0]), ['msg_id', 'read_ct', 'enqueued_at', 'vt', 'message', 'headers'])
    assert.equal((await call(socket.anon, 'read', { queue_name: 'jobs', sleep_seconds: 60, n: 2 })).json?.length ?? 0, 0)
  })
})
