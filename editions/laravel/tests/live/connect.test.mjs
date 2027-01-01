// AI tools that connect with a click instead of a token
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, other, app
const CLAUDE = 'https://claude.ai/oauth/claude-code-client-metadata'
const back = 'https://tool.example.com/callback'
const post = (step, body) => socket.send('POST', `/api/mcp/oauth/${step}`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString(), raw: true })
const proof = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}
const wish = (p, more = {}) => ({ client_id: app.client_id, redirect_uri: back, response_type: 'code', code_challenge: p.challenge, code_challenge_method: 'S256', state: 's&1', scope: 'database:read database:write', resource: `${socket.url}/mcp`, ...more })
const look = (request, who = boss) => who.as('GET', `/api/self-hosted/oauth/authorize?${new URLSearchParams(request)}`)
const decide = (request, more = {}, who = boss) => who.as('POST', '/api/self-hosted/oauth/authorize', { body: { request, decision: 'allow', write: false, ...more } })
const mcp = (token, method = 'tools/list', params = {}, query = '', path = '/mcp') => socket.send('POST', `${path}${query}`, { headers: { accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: { jsonrpc: '2.0', id: 1, method, params } })
const codeFor = async (p, more = {}, choice = {}) => {
  const answer = await decide(wish(p, more), choice)
  assert.equal(answer.status, 200, answer.text)
  return new URL(answer.json.redirect_to)
}
const connect = async (choice = {}, more = {}) => {
  const p = proof()
  const code = (await codeFor(p, more, choice)).searchParams.get('code')
  const done = await post('token', { grant_type: 'authorization_code', client_id: more.client_id ?? app.client_id, code, code_verifier: p.verifier, redirect_uri: more.redirect_uri ?? back })
  assert.equal(done.status, 200, done.text)
  return done.json
}

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  const { json } = await boss.as('POST', '/api/platform/organizations/default-org-slug/members/invitations', { body: { email: 'd@example.com', role_id: 3 } })
  await socket.send('POST', `/api/platform/organizations/default-org-slug/members/invitations/${json.token}`, { body: { username: 'dev', password: 'a-long-password' } })
  other = await socket.signIn('dev', 'a-long-password')
  await socket.sql("create table public.t (id integer primary key); insert into public.t values (7)")
})
after(() => socket.stop())

describe('connecting an AI tool', () => {
  test('a tool without a key learns where its person signs in', async () => {
    const refused = await mcp('', 'tools/list', {}, '?read_only=false')
    assert.equal(refused.status, 401)
    const [, about] = refused.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)
    assert.match(refused.headers.get('www-authenticate'), /scope="database:read database:write"/)
    const resource = (await socket.send('GET', new URL(about).pathname)).json
    assert.equal(resource.resource, `${socket.url}/mcp`)
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const server = await socket.send('GET', path)
      assert.equal(server.status, 200)
      assert.equal(server.headers.get('access-control-allow-origin'), '*')
      assert.deepEqual([server.json.issuer, server.json.token_endpoint], [resource.authorization_servers[0], `${socket.url}/api/mcp/oauth/token`])
    }
    // The project's own sign-in for apps is something else
    assert.equal((await socket.send('GET', '/.well-known/openid-configuration/auth/v1')).json.issuer, `${socket.url}/auth/v1`)
  })
  test('it registers itself, with addresses that are safe', async () => {
    const json = (body) => socket.send('POST', '/api/mcp/oauth/register', { body })
    const made = await json({ client_name: 'A tool', redirect_uris: [back, 'http://127.0.0.1:1234/cb', 'cursor://back/x'], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' })
    assert.equal(made.status, 201, made.text)
    app = made.json
    for (const body of [{ redirect_uris: ['javascript:alert(1)'] }, { redirect_uris: ['http://example.com'] }, { redirect_uris: [] }, { redirect_uris: [back], token_endpoint_auth_method: 'client_secret_post' }]) assert.equal((await json(body)).status, 400, JSON.stringify(body))
    assert.equal((await json({ client_name: 'Claude  Code', redirect_uris: [back] })).json.client_name, 'An app')
  })
  test('the owner sees who asks for what', async () => {
    const shown = await look(wish(proof()))
    assert.equal(shown.status, 200, shown.text)
    assert.deepEqual([shown.json.app.name, shown.json.app.kind, shown.json.returnsTo, shown.json.returnsToThisComputer, shown.json.project.ref, shown.json.asksToWrite], ['A tool', 'registered', 'tool.example.com', false, 'default', true])
    const local = await look(wish(proof(), { redirect_uri: 'http://127.0.0.1:55555/cb' }))
    assert.deepEqual([local.status, local.json.returnsToThisComputer, local.json.returnsTo], [200, true, '127.0.0.1:55555'])
    const known = await look(wish(proof(), { client_id: CLAUDE, redirect_uri: 'http://localhost:4000/callback' }))
    assert.deepEqual([known.status, known.json.app?.name, known.json.app?.kind], [200, 'Claude Code', 'known'], known.text)
  })
  test('only the owner decides, on a page of Socket', async () => {
    assert.equal((await look(wish(proof()), other)).status, 403)
    assert.equal((await decide(wish(proof()), {}, other)).status, 403)
    assert.equal((await socket.send('POST', '/api/self-hosted/oauth/authorize', { body: { request: wish(proof()), decision: 'allow' } })).status, 401)
    assert.equal((await boss.as('POST', '/api/self-hosted/oauth/authorize', { headers: { origin: 'https://evil.example.org', 'sec-fetch-site': 'cross-site' }, body: { request: wish(proof()), decision: 'allow' } })).status, 403)
    assert.match((await socket.send('GET', `/oauth/authorize?${new URLSearchParams(wish(proof()))}`)).headers.get('location'), /\/sign-in\?returnTo=%2Foauth%2Fauthorize%3F/)
  })
  test('a wrong question ends on the page, not at an address somebody made up', async () => {
    for (const more of [{ redirect_uri: 'https://evil.example.org' }, { redirect_uri: `${back}/x` }, { client_id: `sock_${'0'.repeat(32)}` }, { client_id: 'https://claude.ai/' }, { response_type: 'token' }, { code_challenge: 'x' }, { code_challenge_method: 'plain' }, { resource: 'https://evil.example.org/mcp' }, { resource: `${socket.url}/projects/nothing/mcp` }]) {
      for (const answer of [await look(wish(proof(), more)), await decide(wish(proof(), more))]) {
        assert.equal(answer.status, 400, JSON.stringify(more))
        assert.equal(answer.json.redirect_to, undefined)
      }
    }
  })
  test('yes gives tokens that read one project, no gives nothing', async () => {
    const no = new URL((await decide(wish(proof()), { decision: 'deny' })).json.redirect_to)
    assert.deepEqual([no.searchParams.get('error'), no.searchParams.get('code'), no.searchParams.get('state')], ['access_denied', null, 's&1'])
    const p = proof()
    const to = await codeFor(p)
    assert.deepEqual([to.origin + to.pathname, to.searchParams.get('state'), to.searchParams.get('iss')], [back, 's&1', socket.url])
    const { access_token, scope } = await connect()
    assert.equal(scope, 'database:read')
    assert.equal((await mcp(access_token)).status, 200)
    const read = await mcp(access_token, 'tools/call', { name: 'execute_sql', arguments: { query: 'select id from public.t' } })
    assert.match(read.text, /7/)
    assert.match((await mcp(access_token, 'tools/call', { name: 'execute_sql', arguments: { query: 'insert into public.t values (8)' } })).text, /isError|error/)
    const writes = await mcp(access_token, 'tools/list', {}, '?read_only=false')
    assert.equal(writes.status, 403)
    assert.match(writes.headers.get('www-authenticate'), /insufficient_scope/)
    // It is no access token for the rest
    assert.equal((await socket.send('GET', '/v1/projects', { headers: { authorization: `Bearer ${access_token}` } })).status, 401)
    assert.equal((await socket.send('GET', '/rest/v1/t', { headers: { apikey: access_token } })).status, 401)
  })
  test('writing is given only when it was asked for and ticked', async () => {
    assert.equal((await connect({ write: true }, { scope: 'database:read' })).scope, 'database:read')
    const { access_token, scope } = await connect({ write: true })
    assert.equal(scope, 'database:read database:write')
    const insert = (id, query) => mcp(access_token, 'tools/call', { name: 'execute_sql', arguments: { query: `insert into public.t values (${id})` } }, query)
    await insert(9, '')
    await insert(10, '?read_only=false')
    const left = await mcp(access_token, 'tools/call', { name: 'execute_sql', arguments: { query: 'select id from public.t order by id' } })
    assert.match(left.text, /10/)
    assert.doesNotMatch(left.text, /:9\b|: 9\b/)
  })
  test('a code works once, for the app and the proof that it belongs to', async () => {
    for (const wrong of [{ code_verifier: proof().verifier }, { client_id: 'sock_x' }, { redirect_uri: 'https://other.example.com' }, { resource: 'https://evil.example.org/mcp' }]) {
      const p = proof()
      const code = (await codeFor(p)).searchParams.get('code')
      const fields = { grant_type: 'authorization_code', client_id: app.client_id, code, code_verifier: p.verifier, redirect_uri: back }
      assert.equal((await post('token', { ...fields, ...wrong })).json.error, 'invalid_grant', JSON.stringify(wrong))
      assert.equal((await post('token', fields)).json.error, 'invalid_grant', 'the code is spent')
    }
    const p = proof()
    const fields = { grant_type: 'authorization_code', client_id: app.client_id, code: (await codeFor(p)).searchParams.get('code'), code_verifier: p.verifier }
    const all = await Promise.all([1, 2, 3].map(() => post('token', fields)))
    const good = all.filter((answer) => answer.status === 200)
    assert.ok(good.length <= 1)
    // The second try showed that the code had leaked, so nothing made with it is left
    if (good.length) assert.equal((await mcp(good[0].json.access_token)).status, 401)
  })
  test('tokens renew, and an old one that comes back ends the connection', async () => {
    const first = await connect()
    const renew = (refresh_token, more = {}) => post('token', { grant_type: 'refresh_token', client_id: app.client_id, refresh_token, ...more })
    const second = (await renew(first.refresh_token)).json
    assert.equal((await mcp(second.access_token)).status, 200)
    assert.equal((await renew(first.refresh_token)).status, 400)
    assert.equal((await mcp(second.access_token)).status, 200, 'a quick second try is a bad line')
    assert.equal((await renew(second.refresh_token, { client_id: 'sock_other' })).status, 400)
    assert.equal((await mcp(second.access_token)).status, 401)
  })
  test('the owner sees the connected apps and ends one, or the app does', async () => {
    const { access_token } = await connect()
    const list = async () => (await boss.as('GET', '/api/self-hosted/oauth/connections')).json
    const [newest] = await list()
    assert.deepEqual([newest.app_name, newest.project_ref, newest.access], ['A tool', 'default', 'read'])
    assert.doesNotMatch(JSON.stringify(await list()), /hash|sbp_|sbr_|stamp/)
    assert.equal((await other.as('GET', '/api/self-hosted/oauth/connections')).status, 403)
    assert.equal((await boss.as('DELETE', `/api/self-hosted/oauth/connections?id=${newest.id}`)).status, 200)
    assert.equal((await mcp(access_token)).status, 401)
    const again = await connect()
    assert.equal((await post('revoke', { token: again.refresh_token, client_id: 'sock_other' })).status, 200)
    assert.equal((await mcp(again.access_token)).status, 200)
    assert.equal((await post('revoke', { token: again.refresh_token, client_id: app.client_id })).status, 200)
    assert.equal((await mcp(again.access_token)).status, 401)
  })
  test('a token is for the project it was given for', async () => {
    const made = await boss.as('POST', '/api/platform/projects', { body: { name: 'Second' } })
    if (made.status >= 300) return // on Postgres a second project needs a database of its own
    const { ref } = made.json
    const path = `/projects/${ref}/mcp`
    const { access_token } = await connect({}, { resource: `${socket.url}${path}` })
    assert.equal((await mcp(access_token, 'tools/list', {}, '', path)).status, 200)
    assert.equal((await mcp(access_token)).status, 404)
  })
  test('a new password ends every connection', async () => {
    const { access_token } = await connect()
    const changed = await boss.as('POST', '/api/self-hosted/password', { body: { current_password: 'correct horse battery', new_password: 'another long password' } })
    assert.equal(changed.status, 200, changed.text)
    assert.equal((await mcp(access_token)).status, 401)
  })
  test('one visitor cannot fill the server with apps', async () => {
    let last
    for (let i = 0; i < 12; i++) last = await socket.send('POST', '/api/mcp/oauth/register', { body: { redirect_uris: [back] } })
    assert.equal(last.status, 429)
  })
})
