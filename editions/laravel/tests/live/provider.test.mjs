// The project as a sign-in provider for the apps of others
import assert from 'node:assert/strict'
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, ann, ben, app, open_
const back = 'https://notes.example.com/callback'
const settings = (body) => boss.as('PATCH', '/api/platform/auth/default/config', { body })
const admin = (method, path = '', body) => socket.send(method, `/auth/v1/admin/oauth/clients${path}`, { headers: socket.service, body })
const proof = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}
const ask = (client, { challenge }, more = {}) => {
  const query = new URLSearchParams({ client_id: client, redirect_uri: back, response_type: 'code', scope: 'openid email profile', state: 'st&te=1', code_challenge: challenge, code_challenge_method: 'S256', ...more })
  for (const [name, value] of [...query]) if (value === '-') query.delete(name)
  return socket.send('GET', `/auth/v1/oauth/authorize?${query}`)
}
const idOf = (reply) => new URL(reply.headers.get('location')).searchParams.get('authorization_id')
const look = (id, who, headers = {}) => socket.send('GET', `/auth/v1/oauth/authorizations/${id}`, { headers: { ...who.headers, ...headers } })
const decide = (id, who, action, headers = {}) => socket.send('POST', `/auth/v1/oauth/authorizations/${id}/consent`, { headers: { ...who.headers, ...headers }, body: { action } })
const token = (fields, client = app) => socket.send('POST', '/auth/v1/oauth/token', {
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...(client.client_secret ? { authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}` } : {}) },
  body: new URLSearchParams({ ...(client.client_secret ? {} : { client_id: client.client_id }), ...fields }).toString(),
  raw: true,
})
const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'))
/** The whole way: @returns the tokens that the app gets */
const signIn = async (who, client = app, more = {}) => {
  const p = proof()
  const id = idOf(await ask(client.client_id, p, more))
  const shown = await look(id, who)
  const { redirect_url } = shown.json.redirect_url ? shown.json : (await decide(id, who, 'approve')).json
  const code = new URL(redirect_url).searchParams.get('code')
  const done = await token({ grant_type: 'authorization_code', code, redirect_uri: back, code_verifier: p.verifier }, client)
  assert.equal(done.status, 200, done.text)
  return done.json
}

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  ;[ann, ben] = [await socket.user('ann@example.com'), await socket.user('ben@example.com')]
})
after(() => socket.stop())

describe('while it is switched off', () => {
  test('nothing of it answers', async () => {
    for (const [method, path] of [['GET', '/oauth/authorize?client_id=x'], ['POST', '/oauth/token'], ['POST', '/oauth/clients/register'], ['GET', '/.well-known/oauth-authorization-server']]) {
      assert.equal((await socket.send(method, `/auth/v1${path}`, { body: method === 'POST' ? {} : undefined })).status, 404, path)
    }
    assert.equal((await admin('GET')).status, 404)
    assert.deepEqual((await socket.send('GET', '/auth/v1/.well-known/jwks.json')).json, { keys: [] })
  })
})

describe('sign-in for the apps of others', () => {
  before(async () => {
    const saved = await settings({ OAUTH_SERVER_ENABLED: true, OAUTH_SERVER_AUTHORIZATION_PATH: '/oauth/consent', SITE_URL: 'https://home.example.com' })
    assert.equal(saved.status, 200, saved.text)
    assert.doesNotMatch(saved.text, /PRIVATE KEY/)
    const made = await admin('POST', '', { client_name: 'Notes', client_uri: 'https://notes.example.com', redirect_uris: [back] })
    assert.equal(made.status, 201, made.text)
    app = made.json
    open_ = (await admin('POST', '', { client_name: 'Phone', redirect_uris: [back, 'com.example.phone://back'], token_endpoint_auth_method: 'none' })).json
  })

  test('the owner makes, sees, changes and deletes apps', async () => {
    assert.equal(app.client_type, 'confidential')
    assert.equal(app.token_endpoint_auth_method, 'client_secret_basic')
    assert.ok(app.client_secret.length >= 43)
    assert.equal(open_.client_secret, undefined)
    const list = await admin('GET')
    assert.equal(list.json.clients.length, 2)
    assert.doesNotMatch(list.text, /secret"/)
    const other = (await admin('POST', '', { redirect_uris: [back] })).json
    assert.equal((await admin('PUT', `/${other.client_id}`, { client_name: 'New name' })).json.client_name, 'New name')
    assert.equal((await admin('PUT', `/${other.client_id}`, {})).status, 400)
    assert.equal((await admin('PUT', `/${other.client_id}`, { token_endpoint_auth_method: 'none' })).status, 400)
    const renewed = await admin('POST', `/${other.client_id}/regenerate_secret`)
    assert.notEqual(renewed.json.client_secret, other.client_secret)
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: 'x' }, other)).json.error, 'invalid_client')
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: 'x' }, { ...other, client_secret: renewed.json.client_secret })).json.error, 'invalid_grant')
    assert.equal((await admin('POST', `/${open_.client_id}/regenerate_secret`)).status, 400)
    assert.equal((await admin('DELETE', `/${other.client_id}`)).status, 204)
    assert.equal((await admin('GET', `/${other.client_id}`)).status, 404)
    for (const headers of [socket.anon, ann.headers]) assert.equal((await socket.send('GET', '/auth/v1/admin/oauth/clients', { headers })).status, 403)
  })
  test('an app cannot name a dangerous address', async () => {
    for (const url of ['javascript:alert(1)', 'http://example.com/x', 'https://example.com/#x', 'data:text/html,x', '/x', '', 'https://exa mple.com']) {
      assert.equal((await admin('POST', '', { redirect_uris: [url] })).status, 400, url)
    }
    for (const more of [{ redirect_uris: [] }, { redirect_uris: Array(11).fill(back) }, { redirect_uris: [back], logo_uri: 'javascript:x' }, { redirect_uris: [back], grant_types: ['password'] }, { redirect_uris: [back], client_type: 'public', token_endpoint_auth_method: 'client_secret_post' }]) {
      assert.equal((await admin('POST', '', more)).status, 400, JSON.stringify(more))
    }
    const local = await admin('POST', '', { redirect_uris: ['http://localhost:3000/x', 'http://127.0.0.1:8080/'] })
    assert.equal(local.status, 201, local.text)
    await admin('DELETE', `/${local.json.client_id}`)
  })
  test('what it can do stands where apps look for it', async () => {
    for (const path of ['/auth/v1/.well-known/oauth-authorization-server', '/auth/v1/.well-known/openid-configuration', '/.well-known/oauth-authorization-server/auth/v1', '/.well-known/openid-configuration/auth/v1']) {
      const { status, json } = await socket.send('GET', path)
      assert.equal(status, 200, path)
      assert.match(json.issuer, /\/auth\/v1$/)
      assert.equal(json.token_endpoint, `${json.issuer}/oauth/token`)
      assert.equal(json.registration_endpoint, undefined)
    }
  })

  test('somebody says yes, and the app gets tokens and knows who it is', async () => {
    const p = proof()
    const sent = await ask(app.client_id, p, { nonce: 'n-1' })
    assert.equal(sent.status, 302, sent.text)
    const page = new URL(sent.headers.get('location'))
    assert.equal(page.origin + page.pathname, 'https://home.example.com/oauth/consent')
    const shown = await look(idOf(sent), ann)
    assert.equal(shown.status, 200, shown.text)
    assert.deepEqual([shown.json.client.name, shown.json.user.email, shown.json.scope, shown.json.redirect_uri], ['Notes', 'ann@example.com', 'openid email profile', back])
    const yes = await decide(idOf(sent), ann, 'approve')
    const to = new URL(yes.json.redirect_url)
    assert.equal(to.origin + to.pathname, back)
    assert.equal(to.searchParams.get('state'), 'st&te=1')
    const code = to.searchParams.get('code')
    const wrong = [
      [{ code: 'x' }, app], [{ code, code_verifier: 'x'.repeat(43) }, app], [{ code }, app], [{ code, code_verifier: p.verifier, redirect_uri: 'https://other.example.com' }, app], [{ code, code_verifier: p.verifier }, open_],
    ]
    for (const [fields, client] of wrong) {
      const answer = await token({ grant_type: 'authorization_code', ...fields }, client)
      assert.deepEqual([answer.status, answer.json.error], [400, 'invalid_grant'], answer.text)
    }
    const done = await token({ grant_type: 'authorization_code', code, redirect_uri: back, code_verifier: p.verifier })
    assert.equal(done.status, 200, done.text)
    assert.equal(done.json.user, undefined)
    assert.deepEqual([claims(done.json.access_token).client_id, claims(done.json.access_token).sub], [app.client_id, ann.id])
    // The ID token, checked as an app does it
    const { keys } = (await socket.send('GET', '/auth/v1/.well-known/jwks.json')).json
    const [head, body, signature] = done.json.id_token.split('.')
    const { kid } = JSON.parse(Buffer.from(head, 'base64url'))
    const key = createPublicKey({ key: keys.find((one) => one.kid === kid), format: 'jwk' })
    assert.ok(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url')))
    const about = claims(done.json.id_token)
    assert.deepEqual([about.aud, about.sub, about.nonce, about.email, about.email_verified, about.role], [app.client_id, ann.id, 'n-1', 'ann@example.com', true, undefined])
    // Twice does not work
    assert.equal((await token({ grant_type: 'authorization_code', code, redirect_uri: back, code_verifier: p.verifier })).json.error, 'invalid_grant')
    assert.equal((await decide(idOf(sent), ann, 'approve')).status, 404)
    const info = await socket.send('GET', '/auth/v1/oauth/userinfo', { headers: { authorization: `Bearer ${done.json.access_token}` } })
    assert.deepEqual([info.status, info.json.sub, info.json.email, info.json.phone], [200, ann.id, 'ann@example.com', undefined])
  })
  test('an ID token opens nothing here', async () => {
    const { id_token } = await signIn(ann)
    for (const path of ['/auth/v1/user', '/auth/v1/oauth/userinfo']) assert.equal((await socket.send('GET', path, { headers: socket.as(id_token) })).status, 403, path)
    assert.equal((await socket.send('GET', '/rest/v1/', { headers: { apikey: id_token, authorization: `Bearer ${id_token}` } })).status, 401)
  })
  test('the same app is not asked about again, a wider wish is', async () => {
    await signIn(ann)
    const again = await look(idOf(await ask(app.client_id, proof())), ann)
    assert.ok(again.json.redirect_url?.includes('code='))
    const wider = await look(idOf(await ask(app.client_id, proof(), { scope: 'openid email profile phone' })), ann)
    assert.equal(wider.json.redirect_url, undefined)
    assert.equal(wider.json.scope, 'openid email profile phone')
  })
  test('a no goes back to the app', async () => {
    const id = idOf(await ask(app.client_id, proof(), { scope: 'email phone' }))
    await look(id, ben)
    const no = new URL((await decide(id, ben, 'deny')).json.redirect_url)
    assert.deepEqual([no.searchParams.get('error'), no.searchParams.get('code')], ['access_denied', null])
    assert.equal((await decide(id, ben, 'approve')).status, 400)
  })
  test('nobody answers for somebody else, or from a page of somebody else', async () => {
    const id = idOf(await ask(app.client_id, proof(), { scope: 'email phone' }))
    assert.equal((await decide(id, ben, 'approve')).status, 404)
    await look(id, ben)
    assert.equal((await look(id, ann)).status, 404)
    assert.equal((await decide(id, ann, 'approve')).status, 404)
    for (const answer of [await look(id, ben, { origin: 'https://evil.example.org' }), await decide(id, ben, 'approve', { origin: 'https://evil.example.org' })]) assert.equal(answer.status, 400)
    assert.equal((await look(id, ben, { origin: 'https://home.example.com' })).status, 200)
    assert.equal((await socket.send('GET', `/auth/v1/oauth/authorizations/${id}`, { headers: socket.anon })).status, 403)
  })
  test('a wrong question never leaves for an address that the app has not named', async () => {
    for (const more of [{ redirect_uri: 'https://evil.example.org' }, { redirect_uri: `${back}/more` }, { client_id: randomBytes(4).toString('hex') }, { redirect_uri: '-' }]) {
      const answer = await ask(app.client_id, proof(), more)
      assert.deepEqual([answer.status, answer.headers.get('location')], [400, null], JSON.stringify(more))
    }
    for (const more of [{ response_type: 'token' }, { scope: 'email everything' }, { code_challenge: '-' }, { code_challenge_method: 'S512' }, { resource: 'x' }]) {
      const to = new URL((await ask(app.client_id, proof(), more)).headers.get('location'))
      assert.deepEqual([to.origin + to.pathname, to.searchParams.get('error'), to.searchParams.get('state')], [back, 'invalid_request', 'st&te=1'], JSON.stringify(more))
    }
  })
  test('two answers at the same moment give one code', async () => {
    const id = idOf(await ask(app.client_id, proof(), { scope: 'openid' }))
    await look(id, ben)
    const all = await Promise.all(Array.from({ length: 4 }, () => decide(id, ben, 'approve')))
    assert.equal(all.filter((answer) => answer.status === 200).length, 1)
  })

  test('the app renews its tokens, and only itself can', async () => {
    const first = await signIn(ann, open_)
    const renew = (refresh_token, client) => token({ grant_type: 'refresh_token', refresh_token }, client)
    assert.equal((await renew(first.refresh_token, app)).json.error, 'invalid_client')
    assert.equal((await socket.send('POST', '/auth/v1/token?grant_type=refresh_token', { headers: socket.anon, body: { refresh_token: first.refresh_token } })).json.error, 'invalid_client')
    assert.equal((await renew(ann.refresh, open_)).json.error, 'invalid_client')
    const second = await renew(first.refresh_token, open_)
    assert.equal(second.status, 200, second.text)
    assert.equal(claims(second.json.access_token).client_id, open_.client_id)
    assert.deepEqual([(await renew('nothing', open_)).status, (await renew('nothing', open_)).json.error], [400, 'invalid_grant'])
  })
  test('the token of an app reads who it is, and changes nothing about the account', async () => {
    const { access_token } = await signIn(ann)
    const as = socket.as(access_token)
    assert.equal((await socket.send('GET', '/auth/v1/user', { headers: as })).json.id, ann.id)
    for (const [method, path, body] of [['PUT', '/user', { password: 'another-long-one' }], ['POST', '/factors', { factor_type: 'totp' }], ['POST', '/logout'], ['GET', '/reauthenticate'], ['GET', '/user/oauth/grants'], ['GET', '/passkeys']]) {
      assert.equal((await socket.send(method, `/auth/v1${path}`, { headers: as, body })).status, 403, path)
    }
    const id = idOf(await ask(open_.client_id, proof()))
    assert.equal((await look(id, { headers: as })).status, 403)
  })
  test('policies can tell an app from the person', async () => {
    await socket.sql(`create table public.papers (id integer primary key, owner uuid);
      create policy own on public.papers for select to authenticated using (owner = auth.uid() and auth.jwt() ->> 'client_id' is null);
      insert into public.papers values (1, '${ann.id}');`)
    const { access_token } = await signIn(ann)
    const read = async (jwt) => (await socket.send('GET', '/rest/v1/papers', { headers: socket.as(jwt) })).json.length
    assert.deepEqual([await read(ann.jwt), await read(access_token)], [1, 0])
  })
  test('somebody sees what they have allowed and takes it back', async () => {
    const got = await signIn(ben, app, { scope: 'openid email profile' })
    const grants = (method, query = '') => socket.send(method, `/auth/v1/user/oauth/grants${query}`, { headers: ben.headers })
    const list = await grants('GET')
    assert.ok(list.json.some((one) => one.client.name === 'Notes' && one.scopes.includes('profile')))
    assert.equal((await grants('DELETE', `?client_id=${app.client_id}`)).status, 204)
    assert.equal((await grants('DELETE', `?client_id=${app.client_id}`)).status, 404)
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: got.refresh_token })).json.error, 'invalid_grant')
    assert.equal((await socket.send('GET', '/auth/v1/oauth/userinfo', { headers: { authorization: `Bearer ${got.access_token}` } })).status, 403)
    // Their own session stays
    assert.equal((await socket.send('GET', '/auth/v1/user', { headers: ben.headers })).status, 200)
    assert.equal((await look(idOf(await ask(app.client_id, proof())), ben)).json.redirect_url, undefined)
  })
  test('one place at a time counts what the person signed in to, not the apps', async () => {
    const got = await signIn(ann, open_)
    await settings({ SESSIONS_SINGLE_PER_USER: true })
    const own = (await socket.send('POST', '/auth/v1/token?grant_type=password', { headers: socket.anon, body: { email: ann.email, password: ann.password } })).json
    ann = { ...ann, jwt: own.access_token, refresh: own.refresh_token, headers: socket.as(own.access_token) }
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: got.refresh_token }, open_)).status, 200)
    await signIn(ann, open_)
    assert.equal((await socket.send('GET', '/auth/v1/user', { headers: ann.headers })).status, 200)
    await settings({ SESSIONS_SINGLE_PER_USER: false })
  })
  test('apps register themselves only where the owner allows it', async () => {
    const register = (body) => socket.send('POST', '/auth/v1/oauth/clients/register', { body })
    assert.equal((await register({ redirect_uris: [back] })).status, 403)
    await settings({ OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: true })
    assert.match((await socket.send('GET', '/auth/v1/.well-known/oauth-authorization-server')).json.registration_endpoint, /\/oauth\/clients\/register$/)
    const made = await register({ client_name: 'A tool', redirect_uris: ['http://localhost:9999/callback'], token_endpoint_auth_method: 'none' })
    assert.deepEqual([made.status, made.json.registration_type, made.json.client_secret], [201, 'dynamic', undefined])
    let last
    for (let i = 0; i < 10; i++) last = await register({ redirect_uris: [back] })
    assert.equal(last.status, 429)
    await settings({ OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: false })
  })
  test('a deleted app is out at once', async () => {
    const got = await signIn(ann)
    assert.equal((await admin('DELETE', `/${app.client_id}`)).status, 204)
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: got.refresh_token })).json.error, 'invalid_client')
    assert.equal((await socket.send('GET', '/auth/v1/oauth/userinfo', { headers: { authorization: `Bearer ${got.access_token}` } })).status, 403)
    assert.equal((await ask(app.client_id, proof())).status, 400)
  })
})
