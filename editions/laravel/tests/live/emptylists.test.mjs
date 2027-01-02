// The lists that say what there is can be sorted while nothing is in them, as somebody does who looks into a new project
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss
before(async () => {
  socket = await start()
  boss = await socket.signIn()
})
after(() => socket.stop())

test('an empty list can be sorted, filtered and joined', async () => {
  for (const query of [
    'select * from pg_policies order by schemaname, tablename, policyname', "select policyname from pg_policies where qual like '%x%' order by qual desc", 'select tablename, count(*) from pg_policies group by tablename order by tablename',
    'select t.tablename, p.policyname from pg_tables t left join pg_policies p on p.tablename = t.tablename order by p.policyname, t.tablename limit 3',
  ]) {
    const { status, text } = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query } })
    assert.equal(status, 200, `${query}: ${text}`)
  }
})
