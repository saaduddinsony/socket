import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { mysql, owner, start } from './harness.mjs'

let socket, boss
const org = '/api/platform/organizations/default/members'
const codeFor = (letters, shift = 0) => {
  const bits = [...letters].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)))
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + shift))
  const hash = createHmac('sha1', key).update(time).digest()
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
const join = async (email, role_id, by = boss) => {
  const { json, status, text } = await by.as('POST', `${org}/invitations`, { body: { email, role_id } })
  assert.equal(status, 201, text)
  const made = await socket.send('POST', `${org}/invitations/${json.token}`, { body: { username: email.split('@')[0], password: 'a-long-password' } })
  assert.equal(made.status, 201, made.text)
  assert.equal((await socket.send('POST', `${org}/invitations/${json.token}`, { body: { username: 'again', password: 'a-long-password' } })).status, 404, 'a link works once')
  return socket.signIn(email.split('@')[0], 'a-long-password')
}
const query = (who, sql) => who.as('POST', '/api/platform/pg-meta/default/query', { body: { query: sql } })

before(async () => {
  socket = await start()
  boss = await socket.signIn()
})
after(() => socket.stop())

describe('the team', () => {
  test('somebody who only looks changes nothing and sees no keys', async () => {
    const reader = await join('reader@example.com', 4)
    assert.equal((await query(boss, "select vault.create_secret('vault-word', 'a-name')")).status, 200)
    assert.match((await query(boss, 'select decrypted_secret from vault.decrypted_secrets')).text, /vault-word/)
    for (const sql of ['select decrypted_secret from vault.decrypted_secrets', 'select v.* from vault.decrypted_secrets as v', 'select vault.open(secret) as s from vault.secrets', 'rollback; select decrypted_secret from vault.decrypted_secrets', "reset all; select decrypted_secret from vault.decrypted_secrets", "select current_setting('socket.vault', true) as key, decrypted_secret from vault.decrypted_secrets", 'with s as (select * from vault.decrypted_secrets) select * from s']) assert.ok(!(await query(reader, sql)).text.includes('vault-word'), sql)
    assert.ok(!(await query(reader, "select current_setting('socket.vault', true) as key")).text.match(/[0-9a-f]{64}/))
    assert.equal((await query(reader, 'select 1 as a')).status, 200)
    for (const sql of ['create table public.x (id int)', "insert into auth.users (email) values ('x@example.com')", 'delete from auth.users', 'drop table if exists public.x', "select cron.schedule('* * * * *', 'select 1')"]) assert.ok((await query(reader, sql)).status >= 400, sql)
    for (const [method, path, body] of [['POST', '/api/platform/projects', { name: 'mine' }], ['PATCH', '/api/platform/auth/default/config', { DISABLE_SIGNUP: true }], ['POST', `${org}/invitations`, { email: 'friend@example.com', role_id: 1 }], ['PATCH', `${org}/owner`, { role_id: 4 }], ['DELETE', '/api/platform/projects/default', {}], ['POST', '/api/platform/auth/default/users', { email: 'x@example.com', password: 'a-long-password' }], ['POST', '/api/platform/storage/default/buckets', { id: 'x', public: true }]]) {
      const { status, text } = await reader.as(method, path, { body })
      assert.ok(status >= 400 && status < 500, `${method} ${path}: ${status} ${text}`)
    }
    for (const path of ['/api/platform/projects/default/settings', '/api/v1/projects/default/api-keys?reveal=true', '/api/platform/props/project/default', '/api/platform/projects/default']) {
      const { text } = await reader.as('GET', path)
      assert.ok(!text.includes(socket.project.service_key), `${path} shows the service key`)
      assert.ok(!text.includes(socket.project.jwt_secret), `${path} shows the secret`)
    }
  })

  test('nobody gives a role above their own', async () => {
    const admin = await join('admin@example.com', 2)
    const developer = await join('dev@example.com', 3)
    assert.equal((await admin.as('POST', `${org}/invitations`, { body: { email: 'x@example.com', role_id: 1 } })).status, 403)
    assert.equal((await developer.as('POST', `${org}/invitations`, { body: { email: 'x@example.com', role_id: 3 } })).status, 403)
    const people = (await boss.as('GET', org)).json
    const id = (name) => people.find((person) => person.username === name).id
    assert.ok((await admin.as('PATCH', `${org}/${id('admin')}`, { body: { role_id: 1 } })).status >= 400)
    assert.ok((await admin.as('DELETE', `${org}/owner`)).status >= 400)
    assert.ok((await developer.as('PATCH', `${org}/${id('dev')}`, { body: { role_id: 2 } })).status >= 400)
    await boss.as('DELETE', `${org}/${id('admin')}`)
    assert.equal((await admin.as('GET', '/api/platform/projects')).status, 401, 'whoever is taken out is out at once')
  })

  test('another website cannot use a person’s session', async () => {
    for (const headers of [{ origin: 'https://evil.example.net' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'null' }]) {
      const { status } = await socket.send('POST', '/api/platform/projects', { headers: { cookie: boss.cookie, ...headers }, body: { name: 'forged' } })
      assert.equal(status, 403, JSON.stringify(headers))
    }
    const { headers } = await socket.send('GET', '/api/platform/projects', { headers: { cookie: boss.cookie, origin: 'https://evil.example.net' } })
    assert.notEqual(headers.get('access-control-allow-origin'), 'https://evil.example.net')
  })

  test('the session is a cookie that scripts and other sites do not get', async () => {
    const { headers } = await socket.send('POST', '/api/self-hosted/sign-in', { body: owner })
    assert.match(headers.get('set-cookie'), /httponly/i)
    assert.match(headers.get('set-cookie'), /samesite=(lax|strict)/i)
    for (const cookie of ['', 'socket_session=x', `${boss.cookie}x`, boss.cookie.slice(0, -2)]) assert.equal((await socket.send('GET', '/api/platform/projects', { headers: { cookie } })).status, 401)
  })
})

describe('two-step login', () => {
  test('asks for the code, takes each once, and recovery codes work', async () => {
    const start = await boss.as('POST', '/api/self-hosted/two-step', { body: { action: 'start', password: owner.password } })
    assert.equal(start.status, 200, start.text)
    assert.equal((await boss.as('POST', '/api/self-hosted/two-step', { body: { action: 'confirm', code: '000000' } })).status, 403)
    const done = await boss.as('POST', '/api/self-hosted/two-step', { body: { action: 'confirm', code: codeFor(start.json.secret, -1) } })
    assert.equal(done.json.recovery_codes.length, 10)
    const first = await socket.signIn()
    assert.ok(!first.cookie, 'the password alone does not let in')
    assert.ok(first.json.ticket)
    const step = (code) => socket.send('POST', '/api/self-hosted/sign-in', { body: { ticket: first.json.ticket, code } })
    assert.equal((await step('123456')).status, 401)
    const code = codeFor(start.json.secret, 1)
    assert.equal((await step(code)).status, 200)
    assert.equal((await step(code)).status, 401, 'the same code again')
    assert.equal((await step(done.json.recovery_codes[0])).status, 200)
    assert.equal((await step(done.json.recovery_codes[0])).status, 401, 'the same recovery code again')
    assert.equal((await socket.send('POST', '/api/self-hosted/sign-in', { body: { ticket: `${first.json.ticket}x`, code: done.json.recovery_codes[1] } })).status, 401)
  })
})

describe('a second project', { skip: mysql ? false : 'on Postgres it needs a database of its own' }, () => {
  test('knows nothing of the first, and its keys open nothing else', async () => {
    const made = await boss.as('POST', '/api/platform/projects', { body: { name: 'Second', ref: 'second' } })
    assert.equal(made.status, 201, made.text)
    const second = socket.config().projects.second
    const keys = (key) => ({ apikey: key, authorization: `Bearer ${key}` })
    await socket.sql('create table public.mine (id int primary key); create policy r on public.mine for select using (true); insert into public.mine values (1)')
    const at = (ref, key) => socket.send('GET', `${ref === 'default' ? '' : `/projects/${ref}`}/rest/v1/mine`, { headers: keys(key) })
    assert.equal((await at('default', socket.project.anon_key)).status, 200)
    assert.equal((await at('default', second.service_key)).status, 401)
    assert.equal((await at('second', socket.project.service_key)).status, 401)
    assert.equal((await at('second', second.service_key)).status, 404)
    const other = (sql) => socket.send('POST', '/projects/second/socket/v1/admin/schema/apply', { headers: keys(second.service_key), body: { sql } })
    assert.equal((await other(`create table public.mine (id int primary key, x text)`)).status, 200)
    for (const name of [`${socket.project.prefix}mine`, `"${socket.project.prefix}auth__users"`, 'default.mine']) assert.ok((await other(`create table public.copy as select * from ${name}`)).status >= 400, name)
    for (const ref of ['nothing', '..', 'SECOND', '%2e%2e']) assert.ok((await socket.raw(`/projects/${ref}/rest/v1/mine`, 'GET', keys(second.service_key))).status >= 400, ref)
    assert.equal((await boss.as('DELETE', '/api/platform/projects/second')).status, 200)
    assert.equal((await at('default', socket.project.service_key)).json.length, 1, 'the first one is untouched')
  })
})
