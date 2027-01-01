// The log of sign-ins, and the daily figures of custom reports
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, dev, ann
const at = '/api/platform/auth/default/audit-log'
const log = async (query = '', who = boss) => {
  const answer = await who.as('GET', `${at}${query}`)
  assert.equal(answer.status, 200, answer.text)
  return answer.json
}

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  const { json } = await boss.as('POST', '/api/platform/organizations/default/members/invitations', { body: { email: 'dev@example.com', role_id: 4 } })
  await socket.send('POST', `/api/platform/organizations/default/members/invitations/${json.token}`, { body: { username: 'dev', password: 'a-long-password' } })
  dev = await socket.signIn('dev', 'a-long-password')
  ann = await socket.user('Ann_100%@example.com')
  await socket.user('bob@example.com')
})
after(() => socket.stop())

test('it says who did what, the newest first', async () => {
  const { entries, more } = await log()
  assert.equal(more, false)
  assert.deepEqual(entries.map(({ action, actor }) => [action, actor]), [['login', 'bob@example.com'], ['user_signedup', 'bob@example.com'], ['login', 'ann_100%@example.com'], ['user_signedup', 'ann_100%@example.com']])
  const login = entries[2]
  assert.equal(login.actorId, ann.id)
  assert.equal(login.provider, 'email' in login ? login.email : login.payload.traits.provider)
  assert.equal(login.ip, '127.0.0.1')
  assert.match(login.at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
})
test('it can be searched by address, person and action', async () => {
  const names = async (query) => (await log(query)).entries.map(({ actor }) => actor)
  assert.deepEqual(await names('?search=ANN'), ['ann_100%@example.com', 'ann_100%@example.com'])
  assert.deepEqual(await names(`?search=${encodeURIComponent('0%@')}`), ['ann_100%@example.com', 'ann_100%@example.com'])
  assert.deepEqual(await names(`?search=${encodeURIComponent('b%b')}`), [], 'a % is only a %')
  assert.deepEqual(await names(`?search=${encodeURIComponent('a_n')}`), [], 'an _ is only an _')
  assert.deepEqual(await names(`?search=${ann.id}&action=login`), ['ann_100%@example.com'])
  assert.deepEqual(await names(`?search=${encodeURIComponent("'\\\" or 1=1 !")}`), [])
  for (const wrong of ['?action=log-in', '?before_at=now&before_id=1', '?before_at=2026-01-01']) assert.equal((await boss.as('GET', `${at}${wrong}`)).status, 400, wrong)
})
test('a long log comes in pages that miss and repeat nothing', async () => {
  for (let i = 0; i < 52; i++) await socket.send('POST', '/auth/v1/logout', { headers: socket.as((await socket.send('POST', '/auth/v1/token?grant_type=password', { headers: socket.anon, body: { email: 'bob@example.com', password: 'a-long-password' } })).json?.access_token ?? '') })
  const first = await log('?search=bob')
  assert.equal(first.entries.length, 50)
  assert.equal(first.more, true)
  const seen = [...first.entries]
  for (let page = first; page.more; ) {
    const last = page.entries.at(-1)
    page = await log(`?search=bob&before_at=${encodeURIComponent(last.at)}&before_id=${last.id}`)
    seen.push(...page.entries)
  }
  assert.equal(new Set(seen.map(({ id }) => id)).size, seen.length)
  assert.equal(seen.at(-1).action, 'user_signedup')
})
test('members who may only look do not read it', async () => {
  assert.equal((await dev.as('GET', at)).status, 403)
})
test('a report adds up each day', async () => {
  const day = new Date().toISOString().slice(0, 10)
  const week = new Date(Date.now() - 6 * 86_400_000).toISOString()
  const stats = async (attribute) => (await boss.as('GET', `/api/platform/projects/default/daily-stats?attribute=${attribute}&startDate=${week}&endDate=${new Date().toISOString()}`)).json
  const all = await stats('total_requests')
  assert.equal(all.data.length, 1)
  assert.equal(all.data[0].period_start, day)
  assert.ok(all.total >= (await stats('total_auth_requests')).total && all.total > 4, JSON.stringify(all))
  assert.equal((await stats('total_egress')).format, 'bytes')
  assert.equal((await stats('ram_usage')).hasNoData, true)
  assert.equal((await boss.as('GET', '/api/platform/projects/default/daily-stats?attribute=total_requests&startDate=x&endDate=y')).status, 400)
  assert.deepEqual((await boss.as('GET', '/api/platform/projects/default/content/unassigned')).json, { data: [] })
})
