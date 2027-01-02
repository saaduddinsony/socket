// Signing in to the dashboard with the account of a company, against a small provider that can also lie
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from './harness.mjs'

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { privateKey, kid: randomBytes(6).toString('hex'), jwk: publicKey.export({ format: 'jwk' }) }
}
const [keys, foreign] = [pair(), pair()]
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const signed = (claims, { key = keys, head = {} } = {}) => {
  const text = `${b64({ alg: 'RS256', typ: 'JWT', kid: keys.kid, ...head })}.${b64(claims)}`
  return `${text}.${sign('sha256', Buffer.from(text), key.privateKey).toString('base64url')}`
}

let socket, boss, provider, issuer, callback, asked, lie
const at = '/api/self-hosted/company-sign-in'
const secret = 'a secret: of/the company+'
const connect = (more = {}) => boss.as('POST', at, { body: { action: 'connect', issuer, clientId: 'socket', clientSecret: secret, ...more } })
const rule = (domain, role = 'developer', more = {}) => boss.as('POST', at, { body: { action: 'domain-rule', domain, role, ...more } })
const config = () => JSON.parse(readFileSync(join(socket.data, 'config.php'), 'utf8').split('\n').slice(1).join('\n'))
const team = async () => (await boss.as('GET', '/api/platform/organizations/default-org-slug/members')).json
const cookieOf = (reply, name) => reply.headers.getSetCookie().map((one) => one.split(';')[0]).find((one) => one.startsWith(`${name}=`) && one.length > name.length + 1)
const get = (path, cookie) => socket.send('GET', path, { headers: cookie ? { cookie } : {} })

/** The whole way there and back. What the provider says about the person is `claims`. */
const visit = async (claims, { returnTo, change = (query) => query } = {}) => {
  const out = await get(`${at}/start${returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`}`)
  assert.equal(out.status, 302, out.text)
  const query = Object.fromEntries(new URL(out.headers.get('location')).searchParams)
  assert.equal(query.redirect_uri, callback)
  const code = randomBytes(8).toString('hex')
  provider.codes.set(code, { query, claims })
  const back = change({ code, state: query.state })
  const reply = await get(`${at}/callback?${new URLSearchParams(back)}`, cookieOf(out, 'socket_company_sign_in'))
  assert.equal(reply.status, 302, reply.text)
  const session = cookieOf(reply, 'socket_dashboard')
  const me = session ? (await get('/api/self-hosted/me', session)).json : null
  return { to: reply.headers.get('location').replace(new URL(callback).origin, ''), session, me, reply, query }
}
const ann = { email: 'ann@acme.example', email_verified: true, given_name: 'Ann' }

before(async () => {
  provider = createServer((request, answer) => {
    const path = request.url.split('?')[0]
    const say = (value, status = 200) => answer.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    let body = ''
    request.on('data', (part) => (body += part)).on('end', () => {
      asked.push({ path, body: Object.fromEntries(new URLSearchParams(body)), headers: request.headers })
      if (path.endsWith('/.well-known/openid-configuration')) {
        return say({ issuer: `${issuer}/`, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`, userinfo_endpoint: `${issuer}/me`, token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'], ...lie.about })
      }
      if (path === '/keys') return say({ keys: [{ ...keys.jwk, kid: keys.kid, alg: 'RS256', use: 'sig' }] })
      if (path === '/me') return say(lie.me ?? {}, lie.me ? 200 : 401)
      const code = provider.codes.get(asked.at(-1).body.code)
      if (!code) return say({ error: 'invalid_grant' }, 400)
      provider.codes.delete(asked.at(-1).body.code)
      const { query, claims } = code
      const verifier = createHash('sha256').update(asked.at(-1).body.code_verifier ?? '').digest('base64url')
      const basic = `Basic ${Buffer.from(['socket', secret].map(encodeURIComponent).join(':')).toString('base64')}`
      if (verifier !== query.code_challenge || asked.at(-1).body.redirect_uri !== query.redirect_uri || request.headers.authorization !== basic) return say({ error: 'invalid_client' }, 401)
      const now = Math.floor(Date.now() / 1000)
      const all = { iss: `${issuer}/`, aud: 'socket', sub: claims.sub ?? claims.email ?? 'x', iat: now, exp: now + 300, nonce: query.nonce, ...claims, ...lie.claims }
      say({ access_token: 'for-me', token_type: 'Bearer', id_token: lie.token ? lie.token(all) : signed(all) })
    })
  })
  provider.codes = new Map()
  asked = []
  lie = {}
  await new Promise((done) => provider.listen(0, '127.0.0.1', done))
  issuer = `http://127.0.0.1:${provider.address().port}`
  socket = await start({ inside: `127.0.0.1:${provider.address().port}` })
  boss = await socket.signIn()
  callback = `${config().url}${at}/callback`
})
beforeEach(() => {
  lie = {}
  asked = []
})
after(() => {
  provider.close()
  socket.stop()
})

describe('setting it up', () => {
  test('nothing is offered before', async () => {
    assert.deepEqual((await get(`${at}/available`)).json, { available: false })
    assert.match((await get(`${at}/start`)).headers.get('location'), /\/sign-in\?company_error=not_configured$/)
    assert.match((await get(`${at}/callback?code=x&state=y`)).headers.get('location'), /company_error=failed$/)
    assert.equal((await rule('acme.example')).status, 400)
    for (const [method, path] of [['GET', at], ['POST', at], ['DELETE', at], ['POST', `${at}/test`]]) assert.equal((await socket.send(method, path, { body: method === 'GET' ? undefined : {} })).status, 401, `${method} ${path}`)
  })

  test('only an address that holds what it says is taken', async () => {
    for (const [more, why] of [[{ issuer: 'acme' }, /https/], [{ issuer: 'http://acme.example' }, /https/], [{ issuer: 'https://10.0.0.8' }, /not on the internet/], [{ issuer: 'https://localhost' }, /not on the internet/], [{ issuer: config().url }, /this Socket itself|https/], [{ issuer: 'https://login.microsoftonline.com/common/v2.0' }, /everybody with a Microsoft account/], [{ issuer: `${issuer}?x=1` }, /without/], [{ clientId: '' }, /client id/], [{ clientSecret: 'short' }, /client secret/]]) {
      const reply = await connect(more)
      assert.ok(reply.status >= 400 && why.test(reply.text), `${JSON.stringify(more)}: ${reply.status} ${reply.text}`)
    }
    for (const about of [{ issuer: 'https://other.example' }, { token_endpoint: 'http://192.168.0.1/token' }, { jwks_uri: 'https://127.0.0.1/keys' }, { authorization_endpoint: 'javascript:alert(1)' }, { jwks_uri: `${issuer}/nothing` }]) {
      lie = { about }
      assert.ok((await connect()).status >= 400, JSON.stringify(about))
    }
    assert.equal(config().company, undefined)
  })

  test('the owner connects it, and the secret is never shown', async () => {
    const reply = await connect({ issuer: `${issuer}/.well-known/openid-configuration` })
    assert.equal(reply.status, 200, reply.text)
    assert.deepEqual(reply.json, { configured: true, issuer: `${issuer}/`, clientId: 'socket', orgClaim: null, needsOrg: false, domainRules: [], callbackUrl: callback, ownerLogins: false, waiting: [] })
    assert.doesNotMatch(reply.text + JSON.stringify(config()), /of\/the company|of\\\/the company/)
    assert.deepEqual((await get(`${at}/available`)).json, { available: true })
    const tried = await boss.as('POST', `${at}/test`, { body: {} })
    assert.deepEqual([tried.status, tried.json.ok, tried.json.keyCount], [200, true, 1])
    for (const [domain, role, more] of [['acme', 'developer'], ['acme.example', 'administrator'], ['acme.example', 'owner'], ['*.example', 'developer'], ['acme.example', 'developer', { org: 'x' }]]) assert.equal((await rule(domain, role, more)).status, 400, `${domain} ${role}`)
    assert.deepEqual((await rule('@Acme.example')).json.domainRules, [{ domain: 'acme.example', role: 'developer' }])
    assert.deepEqual((await connect()).json.domainRules.length, 1, 'the same provider keeps its rules')
  })
})

describe('signing in', () => {
  test('a new person gets the role of the rule, and no password', async () => {
    const { to, me } = await visit(ann, { returnTo: '/project/default/editor?x=1' })
    assert.deepEqual([to, me.email, me.name, me.organizations[0].role_name], ['/project/default/editor?x=1', 'ann@acme.example', 'Ann', 'Developer'])
    for (const password of ['', 'null', 'correct horse battery', null]) assert.equal((await socket.send('POST', '/api/self-hosted/sign-in', { body: { username: 'ann@acme.example', password } })).status, 401)
    const again = await visit({ ...ann, sub: ann.email, email: 'ANN@acme.example' })
    assert.equal(again.me.id, me.id)
    const as = (method, path, body) => socket.send(method, path, { headers: { cookie: again.session }, body })
    for (const reply of [await as('POST', '/api/self-hosted/password', { current_password: '', new_password: 'a long enough one' }), await as('POST', '/api/self-hosted/two-step', { action: 'start', password: '' })]) assert.ok(reply.status === 400 && /with your company/.test(reply.text), reply.text)
    assert.equal((await as('GET', at)).status, 403)
    assert.equal((await as('POST', at, { action: 'domain-rule', domain: 'x.example', role: 'developer' })).status, 403)
  })

  test('the way back leads to this dashboard only', async () => {
    for (const returnTo of ['https://evil.example', '//evil.example', '/\\evil.example', '/a\nb', 'x']) assert.equal((await visit(ann, { returnTo })).to, '/', returnTo)
  })

  test('nobody comes in without every check', async () => {
    const before = (await team()).length
    const now = Math.floor(Date.now() / 1000)
    const lies = {
      'another key': { token: (all) => signed(all, { key: foreign }) },
      'no signature': { token: (all) => `${b64({ alg: 'none' })}.${b64(all)}.` },
      'a shared secret': { token: (all) => signed(all, { head: { alg: 'HS256' } }) },
      'no token': { token: () => undefined },
      'another issuer': { claims: { iss: 'https://other.example/' } },
      'the issuer without its slash': { claims: { iss: issuer } },
      'another app': { claims: { aud: 'other' } },
      'several apps': { claims: { aud: ['socket', 'other'] } },
      'several apps, for another one': { claims: { aud: ['socket', 'other'], azp: 'other' } },
      'another sign-in': { claims: { nonce: 'x' } },
      'no nonce': { claims: { nonce: undefined } },
      'run out': { claims: { exp: now - 60 } },
      'no end': { claims: { exp: undefined } },
      'from tomorrow': { claims: { iat: now + 86_400 } },
      'nobody': { claims: { sub: '' } },
    }
    for (const [name, what] of Object.entries(lies)) {
      lie = what
      const { to, session } = await visit({ ...ann, email: 'new@acme.example' })
      assert.deepEqual([to, session], ['/sign-in?company_error=failed', undefined], name)
    }
    lie = {}
    await socket.sql('delete from auth.attempts')
    const people = {
      'an address that was not checked': { email_verified: false }, 'nothing said about that': { email_verified: undefined }, 'a word in place of yes': { email_verified: 'yes' }, 'no address': { email: undefined }, 'no mail address': { email: 'new' },
      'another domain': { email: 'new@other.example' }, 'a domain below': { email: 'new@sub.acme.example' }, 'a domain that ends the same': { email: 'new@notacme.example' }, 'two signs': { email: 'new@other.example@acme.example' }, 'a list': { email: ['new@acme.example'] },
    }
    for (const [name, what] of Object.entries(people)) {
      const { to, session } = await visit({ ...ann, sub: '1', email: 'new@acme.example', ...what })
      assert.deepEqual([to, session], ['/sign-in?company_error=not_allowed', undefined], name)
    }
    assert.equal((await team()).length, before)
    await socket.sql('delete from auth.attempts')
  })

  test('only the browser that began it can end it', async () => {
    for (const change of [({ code }) => ({ code }), ({ code }) => ({ code, state: 'x' }), ({ state }) => ({ state }), ({ state }) => ({ state, error: 'access_denied' }), ({ state }) => ({ state, code: 'made up' })]) assert.match((await visit(ann, { change })).to, /company_error=failed/)
    const first = await get(`${at}/start`)
    const other = await get(`${at}/start`)
    const query = Object.fromEntries(new URL(first.headers.get('location')).searchParams)
    provider.codes.set('one', { query, claims: ann })
    const back = `${at}/callback?code=one&state=${query.state}`
    for (const cookie of [undefined, cookieOf(other, 'socket_company_sign_in'), 'socket_company_sign_in=x.y.z']) assert.match((await get(back, cookie)).headers.get('location'), /company_error=failed/)
    assert.ok(provider.codes.has('one'), 'the provider was not even asked')
    assert.ok(cookieOf(await get(back, cookieOf(first, 'socket_company_sign_in')), 'socket_dashboard'))
    await socket.sql('delete from auth.attempts')
  })

  test('an address that stands with the profile counts only for the same person', async () => {
    const short = { sub: 'n1', email: undefined, email_verified: undefined }
    lie = { me: { sub: 'n2', email: 'nina@acme.example', email_verified: true } }
    assert.match((await visit(short)).to, /not_allowed/)
    lie = { me: { sub: 'n1', email: 'nina@acme.example' } }
    assert.match((await visit(short)).to, /not_allowed/)
    // What the token vouches for does not count for the address over there
    assert.match((await visit({ ...short, email_verified: true })).to, /not_allowed/)
    lie = { me: { sub: 'n1', email: 'nina@acme.example', email_verified: true } }
    assert.equal((await visit(short)).me.email, 'nina@acme.example')
    await socket.sql('delete from auth.attempts')
  })

  test('too many that fail have to wait', async () => {
    for (let n = 0; n < 20; n++) await visit({ ...ann, email: 'no@other.example' })
    asked = []
    assert.match((await visit(ann)).to, /company_error=failed/)
    assert.ok(!asked.some(({ path }) => path === '/token'))
    await socket.signIn()
    await socket.sql('delete from auth.attempts')
  })
})

describe('two companies that are different', () => {
  const rules = [{ domain: 'acme.example', role: 'developer', org: 'acme.example' }, { domain: 'bare.example', role: 'read_only' }]
  const whoIs = (provider, claims) => {
    const given = ['who', provider, rules, claims].map((one) => (typeof one === 'string' ? one : JSON.stringify(one)))
    return JSON.parse(execFileSync('php', [fileURLToPath(new URL('inside.php', import.meta.url)), ...given], { encoding: 'utf8', env: { ...process.env, SOCKET_DATA: socket.data } }))
  }
  let saved
  before(() => (saved = readFileSync(join(socket.data, 'config.php'))))
  after(async () => (await import('node:fs')).writeFileSync(join(socket.data, 'config.php'), saved))

  test('Google says which organization an account belongs to, and a rule has to name it', () => {
    const google = { issuer: 'https://accounts.google.com', org_claim: 'hd' }
    assert.deepEqual(whoIs(google, { ...ann, hd: 'Acme.example' }).slice(0, 2), ['ann@acme.example', 3])
    for (const hd of [undefined, '', 'other.example', ['acme.example'], true]) assert.match(whoIs(google, { ...ann, hd }).error, /organization/, String(hd))
    assert.match(whoIs(google, { ...ann, email: 'x@bare.example', hd: 'bare.example' }).error, /organization/)
  })

  test('Microsoft says whether the domain belongs to the company, and nothing else counts', () => {
    const microsoft = { issuer: 'https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0' }
    for (const xms_edov of [true, 'true', 1, '1']) assert.equal(whoIs(microsoft, { email: 'ann@bare.example', xms_edov })[1], 4)
    for (const claims of [{}, { xms_edov: false }, { xms_edov: 0 }, { xms_edov: 'false' }, { email_verified: true }]) assert.match(whoIs(microsoft, { email: 'ann@bare.example', ...claims }).error, /checked/, JSON.stringify(claims))
    assert.match(whoIs({ issuer: 'https://login.acme.example' }, { email: 'ann@bare.example', xms_edov: true }).error, /checked/)
  })
})

describe('the team', () => {
  const org = '/api/platform/organizations/default-org-slug'
  const invite = async (email, role_id) => (await boss.as('POST', `${org}/members/invitations`, { body: { email, role_id } })).json.token

  test('a rule never changes the role of somebody who is here', async () => {
    const { me } = await visit(ann)
    await rule('acme.example', 'read_only')
    assert.equal((await visit(ann)).me.organizations[0].role_name, 'Developer')
    await boss.as('PATCH', `${org}/members/${me.id}`, { body: { role_id: 4 } })
    await rule('acme.example', 'developer')
    assert.equal((await visit(ann)).me.organizations[0].role_name, 'Read-only')
    await rule('acme.example', 'read_only')
    assert.equal((await visit({ ...ann, email: 'bob@acme.example' })).me.organizations[0].role_name, 'Read-only')
  })

  test('who was removed comes back with an invitation only', async () => {
    const { me, session } = await visit(ann)
    assert.equal((await boss.as('DELETE', `${org}/members/${me.id}`)).status, 200)
    assert.equal((await get('/api/self-hosted/me', session)).status, 401)
    assert.equal((await visit(ann)).to, '/sign-in?company_error=not_allowed')
    await boss.as('DELETE', at, { body: {} })
    await connect()
    await rule('acme.example', 'read_only')
    assert.equal((await visit(ann)).to, '/sign-in?company_error=not_allowed', 'also with a provider that was set anew')
    await invite('ann@acme.example', 3)
    const back = await visit(ann)
    assert.deepEqual([back.me.organizations[0].role_name, back.me.id === me.id], ['Developer', false])
    assert.deepEqual((await boss.as('GET', `${org}/members/invitations`)).json.invitations, [])
    await visit(ann)
  })

  test('an invitation with a password counts for the company too, and a second step stays', async () => {
    const token = await invite('carl@acme.example', 3)
    const joined = await socket.send('POST', `${org}/members/invitations/${token}`, { body: { username: 'carl', password: 'a long enough one' } })
    assert.equal(joined.status, 201, joined.text)
    const carl = await visit({ ...ann, email: 'carl@acme.example' })
    assert.deepEqual([carl.me.username, carl.me.organizations[0].role_name], ['carl', 'Developer'])
    const saved = config()
    saved.users[carl.me.id].totp = 'x'
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(socket.data, 'config.php'), `<?php exit; ?>\n${JSON.stringify(saved)}`)
    const refused = await visit({ ...ann, email: 'carl@acme.example' })
    assert.deepEqual([refused.to, refused.session], ['/sign-in?company_error=two_step', undefined])
  })

  test('the logins of owners and administrators open only when an owner allows it', async () => {
    const choose = (allow) => boss.as('POST', at, { body: { action: 'owner-logins', allow } })
    const dora = { ...ann, email: 'dora@acme.example' }
    const token = await invite('dora@acme.example', 1)
    assert.equal((await visit(dora)).to, '/sign-in?company_error=owner', 'the invitation of an owner needs its link')
    const joined = await socket.send('POST', `${org}/members/invitations/${token}`, { body: { username: 'dora', password: 'a long enough one' } })
    assert.equal(joined.status, 201, joined.text)
    const shut = await visit(dora)
    assert.deepEqual([shut.to, shut.session], ['/sign-in?company_error=owner', undefined])
    // The same for administrators
    const erin = { ...ann, email: 'erin@acme.example' }
    const link = await invite('erin@acme.example', 2)
    assert.equal((await visit(erin)).to, '/sign-in?company_error=owner', 'the invitation of an administrator needs its link')
    const came = await socket.send('POST', `${org}/members/invitations/${link}`, { body: { username: 'erin', password: 'a long enough one' } })
    assert.equal(came.status, 201, came.text)
    assert.deepEqual([(await visit(erin)).to, (await visit(erin)).session], ['/sign-in?company_error=owner', undefined])
    // Nobody else may choose, and nothing but yes and no is taken
    const { session } = await visit(ann)
    const signed = await socket.send('POST', '/api/self-hosted/sign-in', { body: { username: 'erin', password: 'a long enough one' } })
    for (const cookie of [session, signed.headers.get('set-cookie').split(';')[0]]) assert.equal((await socket.send('POST', at, { headers: { cookie }, body: { action: 'owner-logins', allow: true } })).status, 403)
    for (const no of ['true', 1, null]) assert.equal((await choose(no)).status, 400, String(no))
    // Somebody without a password can't become an owner or administrator who is locked out
    const gina = await visit({ ...ann, email: 'gina@acme.example' })
    const promote = (role_id) => boss.as('PATCH', `${org}/members/${gina.me.id}`, { body: { role_id } })
    assert.deepEqual([(await promote(1)).status, (await promote(2)).status, (await promote(4)).status, (await promote(3)).status], [409, 409, 200, 200])
    assert.equal((await choose(true)).json.ownerLogins, true)
    assert.equal((await visit(dora)).me.organizations[0].role_name, 'Owner')
    assert.equal((await visit(erin)).me.organizations[0].role_name, 'Administrator')
    for (const [role_id, name] of [[1, 'Owner'], [2, 'Administrator']]) {
      assert.equal((await promote(role_id)).status, 200)
      assert.equal((await visit({ ...ann, email: 'gina@acme.example' })).me.organizations[0].role_name, name)
      const kept = await choose(false)
      assert.ok(kept.status === 409 && /gina@acme\.example/.test(kept.text) && !/dora|erin/.test(kept.text), kept.text)
    }
    // An administrator without a password comes only while the choice is on
    const hugo = { ...ann, email: 'hugo@acme.example' }
    await invite('hugo@acme.example', 2)
    const { me: chief } = await visit(hugo)
    assert.equal(chief.organizations[0].role_name, 'Administrator')
    // Another provider would shut them out just as well
    const saved = config()
    const { writeFileSync } = await import('node:fs')
    const keep = (what) => writeFileSync(join(socket.data, 'config.php'), `<?php exit; ?>\n${JSON.stringify(what)}`)
    keep({ ...saved, company: { ...saved.company, provider: { ...saved.company.provider, issuer: 'https://old.example/' } } })
    const swapped = await connect()
    assert.ok(swapped.status === 409 && /hugo/.test(swapped.text), swapped.text)
    keep(saved)
    assert.equal((await boss.as('DELETE', `${org}/members/${chief.id}`)).status, 200)
    assert.equal((await promote(3)).status, 200)
    // The same provider keeps the choice, and taking it away closes it
    assert.equal((await connect()).json.ownerLogins, true)
    assert.equal((await choose(false)).json.ownerLogins, false)
    for (const one of [dora, erin]) assert.equal((await visit(one)).to, '/sign-in?company_error=owner')
    assert.equal((await visit({ ...ann, email: 'gina@acme.example' })).me.organizations[0].role_name, 'Developer')
    await choose(true)
    await boss.as('DELETE', at, { body: {} })
    await connect()
    await rule('acme.example', 'read_only')
    assert.equal((await boss.as('GET', at)).json.ownerLogins, false)
  })

  test('a login belongs to the account over there, and not to its address', async () => {
    const [ivy, post] = [{ ...ann, sub: 'n-ivy', email: 'ivy@acme.example', given_name: 'Ivy' }, { ...ann, sub: 'n-new', email: 'ivy@acme.example', given_name: 'Noah', family_name: 'New' }]
    const first = await visit(ivy)
    // A new address over there, and the same login here
    assert.equal((await visit({ ...ivy, email: 'ivy.jones@acme.example' })).me.id, first.me.id)
    // Somebody new has the old address
    const other = await visit(post)
    assert.deepEqual([other.to, other.session], ['/sign-in?company_error=other_account', undefined])
    const waits = (await boss.as('GET', at)).json.waiting
    assert.deepEqual(waits.map(({ login, email, name }) => [login, email, name]), [[first.me.id, 'ivy@acme.example', 'Noah New']])
    assert.equal(JSON.stringify(waits).includes('n-new'), false)
    const answer = (action, more = {}) => boss.as('POST', at, { body: { action, login: waits[0].login, account: waits[0].account, ...more } })
    // Only an owner decides, about exactly this account
    assert.equal((await socket.send('POST', at, { headers: { cookie: first.session }, body: { action: 'let-in', login: waits[0].login, account: waits[0].account } })).status, 403)
    assert.equal((await answer('let-in', { account: 'x' })).status, 409)
    await visit({ ...post, sub: 'n-third' })
    assert.equal((await answer('let-in')).status, 409, 'somebody else waits by now')
    assert.equal((await visit(post)).session, undefined)
    assert.deepEqual((await answer('turn-away')).json.waiting, [])
    assert.equal((await visit(ivy)).me.id, first.me.id)
    // The same person with a new account: the owner lets it in, and the old one opens nothing any more
    assert.equal((await visit(post)).session, undefined)
    assert.deepEqual((await answer('let-in')).json.waiting, [])
    assert.equal((await get('/api/self-hosted/me', first.session)).status, 401)
    assert.equal((await visit(post)).me.id, first.me.id)
    assert.equal((await visit(ivy)).to, '/sign-in?company_error=other_account')
    await answer('turn-away', { account: (await boss.as('GET', at)).json.waiting[0].account })
  })

  test('who was removed stays out with a new address too, until somebody invites them', async () => {
    const jack = { ...ann, sub: 'n-jack', email: 'jack@acme.example' }
    const { me } = await visit(jack)
    assert.equal((await boss.as('DELETE', `${org}/members/${me.id}`)).status, 200)
    assert.equal(JSON.stringify(config().company).includes('n-jack'), false)
    for (const email of ['jack@acme.example', 'jack.new@acme.example']) assert.equal((await visit({ ...jack, email })).to, '/sign-in?company_error=not_allowed', email)
    // nor through the login of somebody else that no account was seen for yet
    const token = await invite('kim@acme.example', 3)
    assert.equal((await socket.send('POST', `${org}/members/invitations/${token}`, { body: { username: 'kim', password: 'a long enough one' } })).status, 201)
    assert.equal((await visit({ ...jack, email: 'kim@acme.example' })).to, '/sign-in?company_error=other_account')
    assert.equal((await visit({ ...ann, sub: 'n-kim', email: 'kim@acme.example' })).me.username, 'kim')
    await invite('jack.new@acme.example', 4)
    assert.equal((await visit({ ...jack, email: 'jack.new@acme.example' })).me.organizations[0].role_name, 'Read-only')
    assert.equal((await visit({ ...jack, email: 'jack.third@acme.example' })).me.email, 'jack.new@acme.example')
  })

  test('a login from before is bound at its first sign-in, and another provider starts anew', async () => {
    const lena = { ...ann, sub: 'n-lena', email: 'lena@acme.example' }
    const { me } = await visit(lena)
    const { writeFileSync } = await import('node:fs')
    const keep = (what) => writeFileSync(join(socket.data, 'config.php'), `<?php exit; ?>\n${JSON.stringify(what)}`)
    const saved = config()
    delete saved.users[me.id].company
    keep(saved)
    assert.equal((await visit(lena)).me.id, me.id)
    assert.deepEqual(config().users[me.id].company, { [`${issuer}/`]: 'n-lena' })
    assert.equal((await visit({ ...lena, sub: 'n-else' })).to, '/sign-in?company_error=other_account')
    const moved = config()
    moved.users[me.id].company = { 'https://old.example/': 'n-old' }
    keep(moved)
    assert.equal((await visit({ ...lena, sub: 'n-else' })).me.id, me.id)
    assert.equal(config().users[me.id].company['https://old.example/'], 'n-old')
  })

  test('raising somebody and closing the door at the same moment leaves nobody outside', async () => {
    const choose = (allow) => boss.as('POST', at, { body: { action: 'owner-logins', allow } })
    const { me } = await visit({ ...ann, email: 'mia@acme.example' })
    const role = (role_id) => boss.as('PATCH', `${org}/members/${me.id}`, { body: { role_id } })
    const won = { role: 0, door: 0 }
    for (let round = 0; round < 12; round++) {
      assert.equal((await choose(true)).status, 200)
      const both = round % 2 ? [role(1 + (round % 4 > 1)), choose(false)] : [choose(false), role(1 + (round % 4 > 1))].reverse()
      const [raised, closed] = await Promise.all(both)
      assert.deepEqual([raised.status, closed.status].sort(), [200, 409], `${raised.text} ${closed.text}`)
      won[raised.status === 200 ? 'role' : 'door']++
      const { users, company } = config()
      assert.ok(users[me.id].role > 2 || company.owners === true)
      assert.equal((await role(3)).status, 200)
    }
    assert.equal(won.role + won.door, 12)
    assert.equal((await choose(false)).status, 200)
  })

  test('the login of the server is not for the company', async () => {
    assert.equal((await boss.as('PATCH', '/api/platform/profile', { body: { primary_email: 'boss@acme.example' } })).status, 200)
    assert.equal((await visit({ ...ann, email: 'boss@acme.example' })).to, '/sign-in?company_error=not_allowed')
  })

  test('the log says who came and who did not, and a removed provider lets nobody stay', async () => {
    await socket.sql('delete from auth.attempts')
    const { session } = await visit(ann)
    const names = (await boss.as('GET', `${org}/audit`)).json.result.map((line) => line.action.name)
    for (const name of ['Signed in with the company', 'Sign-in with the company failed', 'Connected a provider for company sign-in', 'Let in addresses of acme.example with company sign-in', 'Tried the provider for company sign-in']) assert.ok(names.includes(name), `${name}: ${[...new Set(names)]}`)
    assert.equal((await boss.as('DELETE', at, { body: { action: 'domain-rule', domain: 'acme.example' } })).json.domainRules.length, 0)
    assert.match((await visit(ann)).to, /not_allowed/)
    assert.equal((await get('/api/self-hosted/me', session)).status, 200)
    assert.equal((await boss.as('DELETE', at, { body: { action: 'provider' } })).json.configured, false)
    assert.equal((await get('/api/self-hosted/me', session)).status, 401)
    assert.equal((await boss.as('GET', '/api/self-hosted/me')).status, 200)
  })
})
