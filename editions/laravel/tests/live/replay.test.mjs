// Messages of private channels that are kept, and handed to whoever comes later
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, ann
const source = readFileSync(new URL('../../../../frontend/apps/studio/components/interfaces/Realtime/Replay/Replay.utils.ts', import.meta.url), 'utf8')
const query = async (text) => {
  const answer = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: text } })
  assert.ok(answer.status < 300, answer.text)
  return answer.json
}
/** Joins a channel and says what came with it */
const join = async (topic, headers, replay, private_ = true) => {
  const frame = { topic: `realtime:${topic}`, event: 'phx_join', ref: '1', join_ref: '1', payload: { config: { private: private_, broadcast: { ack: true, replay } } } }
  const answer = await socket.send('POST', '/realtime/v1/poll', { headers, body: { send: [JSON.stringify(frame)] } })
  assert.equal(answer.status, 200, answer.text)
  const all = answer.json.messages.map((text) => JSON.parse(text))
  return { ok: all.some((one) => one.event === 'phx_reply' && one.payload.status === 'ok'), missed: all.filter((one) => one.event === 'broadcast').map((one) => one.payload) }
}
const send = (topic, headers, body, how = 'persist=true') => socket.send('POST', `/realtime/v1/api/broadcast/${encodeURIComponent(topic)}/events/message?private=true&${how}`, { headers, body })

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  ann = await socket.user('ann@example.com')
  // As the page writes them
  await query(`create policy "Socket Replay: join and replay" on realtime.messages for select to authenticated using (extension = 'broadcast' and starts_with((select realtime.topic()), 'room:'));
    create policy "Socket Replay: send and store" on realtime.messages for insert to authenticated with check (extension in ('broadcast', 'persistence') and starts_with((select realtime.topic()), 'room:'))`)
})
after(() => socket.stop())

test('whoever joins later gets what was stored, oldest first and up to a hundred', async () => {
  for (let i = 0; i < 30; i++) assert.equal((await send('room:1', ann.headers, { n: i })).status, 202)
  assert.equal((await send('room:1', ann.headers, { n: 'gone' }, 'x=1')).status, 202)
  const { ok, missed } = await join('room:1', ann.headers, { since: Date.now() - 60_000, limit: 100 })
  assert.ok(ok)
  assert.deepEqual(missed.map((one) => one.payload.n), [...Array(30).keys()])
  assert.ok(missed.every((one) => one.meta.replayed))
  assert.equal((await join('room:1', ann.headers, { since: Date.now() - 60_000 })).missed.length, 25)
  assert.deepEqual((await join('room:1', ann.headers, { since: Date.now() - 60_000, limit: 2 })).missed.map((one) => one.payload.n), [28, 29])
  assert.equal((await join('room:1', ann.headers, { since: Date.now() + 60_000 })).missed.length, 0)
  assert.equal((await join('room:1', ann.headers, { since: 0 }, false)).missed.length, 0, 'a public channel is another one')
})
test('only those whom the policies let in', async () => {
  assert.equal((await join('room:1', socket.anon, { since: 0 })).ok, false)
  assert.equal((await join('other', ann.headers, { since: 0 })).ok, false)
  assert.equal((await send('room:1', socket.anon, {})).status, 403)
  assert.equal((await send('other', ann.headers, {})).status, 403)
})
test('the page counts and shows them', async () => {
  await send('room:2', ann.headers, { text: 'a "quoted" word' }, 'persist[ttl]=60')
  const literals = { 'literal(STORED_COUNT_LIMIT + 1)': '10001', 'literal(STORED_MESSAGES_PAGE)': '50', 'literal(PAYLOAD_PREVIEW_LENGTH)': '4000' }
  const text = (filter) => source.match(/storedMessagesOfPhpEdition = .*safeSql`([\s\S]*?)`/)[1].replace(/\$\{(.*?)\}/g, (_, name) => (name === 'filter' ? filter : literals[name]))
  const [page] = await query(text(''))
  assert.deepEqual([page.count, page.channels, page.messages.length], [31, 2, 31])
  assert.ok(page.bytes > 0)
  const [one] = await query(text("and starts_with(topic, 'room:2')"))
  assert.equal(one.messages.length, 1)
  const [message] = one.messages
  assert.deepEqual([message.topic, message.event, JSON.parse(message.payload)], ['room:2', 'message', { text: 'a "quoted" word' }])
  assert.ok(Math.abs(new Date(message.expires_at) - Date.now() - 60_000) < 10_000, message.expires_at)
  assert.match(message.inserted_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
})
test('the off switch stops storing and nothing else', async () => {
  await query(source.match(/TURN_OFF_SQL = safeSql`([\s\S]*?)`/)[1])
  assert.equal((await send('room:1', ann.headers, {})).status, 403)
  assert.equal((await send('room:1', ann.headers, {}, 'x=1')).status, 202)
  assert.equal((await join('room:1', ann.headers, { since: 0, limit: 100 })).missed.length, 30)
  await query(source.match(/TURN_ON_SQL = safeSql`([\s\S]*?)`/)[1])
  assert.equal((await send('room:1', ann.headers, {})).status, 202)
})
