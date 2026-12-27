// Sign-in through another service, and the app's own questions before somebody gets in. A small server
// here plays the service: it is given to the project as its Keycloak.
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, there, base, person, answer
const asked = []
const settings = async (body) => {
  const { status, text } = await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body })
  assert.equal(status, 200, text)
}
const hash = (text) => createHash('sha256').update(text).digest('base64url')

before(async () => {
  socket = await start()
  there = createServer(async (request, reply) => {
    let body = ''
    for await (const part of request) body += part
    asked.push({ path: request.url, headers: request.headers, body })
    const say = (json, status = 200) => reply.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json))
    if (request.url.endsWith('/token')) return new URLSearchParams(body).get('code') === 'good' ? say({ access_token: 'theirs', refresh_token: 'theirs-too' }) : say({ error: 'invalid_grant' }, 400)
    if (request.url.endsWith('/userinfo')) return request.headers.authorization === 'Bearer theirs' ? say(person) : say({}, 401)
    return say(answer ?? {}, answer === null ? 500 : 200)
  })
  await new Promise((done) => there.listen(0, '127.0.0.1', done))
  base = `http://localhost:${there.address().port}`
  await settings({ DISABLE_SIGNUP: false, SITE_URL: 'https://app.example.com', URI_ALLOW_LIST: 'https://app.example.com/**', EXTERNAL_KEYCLOAK_ENABLED: true, EXTERNAL_KEYCLOAK_CLIENT_ID: 'this-app', EXTERNAL_KEYCLOAK_SECRET: 'between-us', EXTERNAL_KEYCLOAK_URL: base })
})
after(() => {
  there.close()
  socket.stop()
})

/** From the button in the app to the way back into it */
const goThrough = async ({ query = '', code = 'good', state } = {}) => {
  const began = await socket.send('GET', `/auth/v1/authorize?provider=keycloak&redirect_to=${encodeURIComponent('https://app.example.com/in')}${query}`)
  assert.equal(began.status, 302, began.text)
  const there = new URL(began.headers.get('location'))
  const back = await socket.send('GET', `/auth/v1/callback?code=${code}&state=${state ?? there.searchParams.get('state')}`)
  return { there, back, to: new URL(back.headers.get('location')) }
}

test('somebody new gets an account, and the same one the next time', async () => {
  person = { sub: 'p-1', email: 'new@example.com', email_verified: true, name: 'New Person' }
  const { there, to } = await goThrough()
  assert.equal(there.origin, base)
  assert.equal(there.searchParams.get('client_id'), 'this-app')
  assert.equal(there.searchParams.get('code_challenge_method'), 'S256')
  const given = new URLSearchParams(asked.find(({ path }) => path.endsWith('/token')).body)
  assert.equal(hash(given.get('code_verifier')), there.searchParams.get('code_challenge'))
  assert.equal(given.get('client_secret'), 'between-us')
  assert.equal(to.origin + to.pathname, 'https://app.example.com/in')
  const first = new URLSearchParams(to.hash.slice(1))
  assert.equal(first.get('provider_token'), 'theirs')
  const user = async (token) => (await socket.send('GET', '/auth/v1/user', { headers: { ...socket.anon, authorization: `Bearer ${token}` } })).json
  const one = await user(first.get('access_token'))
  assert.equal(one.email, 'new@example.com')
  assert.equal(one.user_metadata.name, 'New Person')
  const second = new URLSearchParams((await goThrough()).to.hash.slice(1))
  assert.equal((await user(second.get('access_token'))).id, one.id)
})

test('an app that asked with a challenge gets a code, good for one try and only with its verifier', async () => {
  person = { sub: 'p-1', email: 'new@example.com', email_verified: true }
  const verifier = 'v'.repeat(50)
  const code = async () => {
    const { to } = await goThrough({ query: `&code_challenge=${hash(verifier)}&code_challenge_method=s256` })
    assert.equal(to.hash, '')
    return to.searchParams.get('code')
  }
  const change = (auth_code, code_verifier) => socket.send('POST', '/auth/v1/token?grant_type=pkce', { headers: socket.anon, body: { auth_code, code_verifier } })
  const taken = await code()
  assert.notEqual((await change(taken, 'w'.repeat(50))).status, 200)
  assert.notEqual((await change(taken, verifier)).status, 200, 'a wrong verifier uses the code up')
  const good = await code()
  const { status, json } = await change(good, verifier)
  assert.equal(status, 200)
  assert.equal(json.user.email, 'new@example.com')
  assert.notEqual((await change(good, verifier)).status, 200)
})

test('a way back that nobody began, or that was used, opens nothing', async () => {
  const { there } = await goThrough()
  for (const state of [there.searchParams.get('state'), 'made-up', '']) {
    const { to } = await goThrough({ state })
    assert.ok(!to.href.includes('access_token'), state)
    assert.match(to.href, /bad_oauth_state/)
  }
  const { to } = await goThrough({ code: 'bad' })
  assert.ok(!to.href.includes('access_token'))
})

test('an address outside the list is not where the session goes', async () => {
  const began = await socket.send('GET', '/auth/v1/authorize?provider=keycloak&redirect_to=https%3A%2F%2Felsewhere.example.net%2F')
  const back = await socket.send('GET', `/auth/v1/callback?code=good&state=${new URL(began.headers.get('location')).searchParams.get('state')}`)
  assert.equal(new URL(back.headers.get('location')).origin, 'https://app.example.com')
})

test('an address the service has not checked opens no account that is there already', async () => {
  const password = 'a-long-Password-1'
  await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email: 'owner@example.com', password, email_confirm: true } })
  for (const email_verified of [false, undefined, 'no', 0]) {
    person = { sub: `p-${email_verified}`, email: 'owner@example.com', email_verified }
    const { to } = await goThrough()
    assert.ok(!to.href.includes('access_token'), String(email_verified))
  }
})

test('who made an account with the address of somebody else is out once the owner comes', async () => {
  const password = 'of-the-Stranger-1'
  await settings({ MAILER_AUTOCONFIRM: false })
  await socket.send('POST', '/auth/v1/signup', { headers: socket.anon, body: { email: 'claimed@example.com', password } })
  person = { sub: 'p-claimed', email: 'claimed@example.com', email_verified: true }
  const { to } = await goThrough()
  assert.ok(to.hash.includes('access_token'), to.href)
  const { status } = await socket.send('POST', '/auth/v1/token?grant_type=password', { headers: socket.anon, body: { email: 'claimed@example.com', password } })
  assert.equal(status, 400)
})

test('an address of the app may add to the token and refuse somebody new', async () => {
  const secret = Buffer.from('a secret between the two').toString('base64')
  const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'))
  const password = 'a-long-Password-1'
  const enter = (email) => socket.send('POST', '/auth/v1/token?grant_type=password', { headers: socket.anon, body: { email, password } })
  await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email: 'hooked@example.com', password, email_confirm: true } })
  await settings({ HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true, HOOK_CUSTOM_ACCESS_TOKEN_URI: `${base}/token-hook`, HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: `v1,whsec_${secret}` })
  const plain = { aud: 'authenticated', role: 'authenticated', sub: 'x', exp: 9999999999, iat: 1, session_id: 'x', aal: 'aal1', email: '', phone: '', is_anonymous: false }
  answer = { claims: { ...plain, team: 'blue' } }
  const { status, json, text } = await enter('hooked@example.com')
  assert.equal(status, 200, text)
  assert.equal(claims(json.access_token).team, 'blue')
  const call = asked.findLast(({ path }) => path === '/token-hook')
  const signed = createHmac('sha256', Buffer.from(secret, 'base64')).update(`${call.headers['webhook-id']}.${call.headers['webhook-timestamp']}.${call.body}`).digest('base64')
  assert.equal(call.headers['webhook-signature'], `v1,${signed}`)
  answer = null
  assert.notEqual((await enter('hooked@example.com')).status, 200, 'no answer, no sign-in')
  await settings({ HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: false, HOOK_BEFORE_USER_CREATED_ENABLED: true, HOOK_BEFORE_USER_CREATED_URI: `${base}/user-hook`, HOOK_BEFORE_USER_CREATED_SECRETS: `v1,whsec_${secret}`, MAILER_AUTOCONFIRM: true })
  answer = { error: { http_code: 403, message: 'Not from here' } }
  const refused = await socket.send('POST', '/auth/v1/signup', { headers: socket.anon, body: { email: 'refused@example.com', password } })
  assert.equal(refused.status, 403, refused.text)
  answer = {}
  assert.equal((await socket.send('POST', '/auth/v1/signup', { headers: socket.anon, body: { email: 'welcome@example.com', password } })).status, 200)
  await settings({ HOOK_BEFORE_USER_CREATED_ENABLED: false })
})
