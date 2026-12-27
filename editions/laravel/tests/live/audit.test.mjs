import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { owner, start } from './harness.mjs'

let socket, boss
const org = '/api/platform/organizations/default'
const day = () => `iso_timestamp_start=${new Date(Date.now() - 86_400_000).toISOString()}&iso_timestamp_end=${new Date(Date.now() + 60_000).toISOString()}`
const log = async (who, path = `${org}/audit`) => (await who.as('GET', `${path}?${day()}`)).json

before(async () => {
  socket = await start()
  boss = await socket.signIn()
})
after(() => socket.stop())

describe('the activity log', () => {
  test('it names who did what, and leaves out what only looks', async () => {
    const query = (sql) => boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: sql } })
    await query('select 1')
    await query('create table public.seen (id int primary key)')
    await socket.send('POST', '/api/self-hosted/sign-in', { body: { username: owner.username, password: 'wrong' } })
    const { json } = await boss.as('POST', `${org}/members/invitations`, { body: { email: 'dev@example.com', role_id: 3 } })
    await socket.send('POST', `${org}/members/invitations/${json.token}`, { body: { username: 'dev', password: 'a-long-password' } })
    const dev = await socket.signIn('dev', 'a-long-password')
    await dev.as('PATCH', '/api/platform/auth/default/config', { body: { DISABLE_SIGNUP: true, SMTP_PASS: 'very-secret-thing' } })
    const all = await log(boss)
    const names = all.result.map((line) => line.action.name)
    for (const name of ['Signed in', 'Sign-in failed for "owner"', 'Ran SQL that changes something', 'Invited dev@example.com', 'Joined the organization', 'Refused: changed the sign-in settings of the project']) assert.ok(names.includes(name), `${name} is missing in ${names.join(', ')}`)
    assert.equal(names.filter((name) => name === 'Ran SQL that changes something').length, 1)
    assert.equal(all.result.find((line) => line.action.name.startsWith('Refused')).actor.metadata[0].email, 'dev@example.com')
    assert.ok(!JSON.stringify(all).includes('very-secret-thing') && !JSON.stringify(all).includes('a-long-password'), 'no password is written down')
    assert.equal((await dev.as('GET', `${org}/audit?${day()}`)).status, 403, 'only administrators read the whole log')
    const own = await log(dev, '/api/platform/profile/audit')
    assert.ok(own.result.length > 0 && own.result.every((line) => line.actor.metadata[0].email === 'dev@example.com'))
  })
})
