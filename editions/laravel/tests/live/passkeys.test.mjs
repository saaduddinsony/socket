// Passkeys, with an authenticator written here: it makes keys and signs as a browser would hand it on.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket
const origin = 'https://app.example.com'
const url64 = (bytes) => Buffer.from(bytes).toString('base64url')
const sha = (data) => createHash('sha256').update(data).digest()
const settings = async (body) => (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body })
const auth = (method, path, body, token) => socket.send(method, `/auth/v1${path}`, { headers: { ...socket.anon, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body })

const head = (kind, n) => (n < 24 ? Buffer.from([(kind << 5) | n]) : n < 256 ? Buffer.from([(kind << 5) | 24, n]) : Buffer.from([(kind << 5) | 25, n >> 8, n & 255]))
const cbor = (value) =>
  typeof value === 'number' ? (value < 0 ? head(1, -1 - value) : head(0, value))
    : Buffer.isBuffer(value) ? Buffer.concat([head(2, value.length), value])
      : typeof value === 'string' ? Buffer.concat([head(3, value.length), Buffer.from(value)])
        : Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])])

const KINDS = {
  'P-256': () => { const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }); const { x, y } = publicKey.export({ format: 'jwk' }); return { cose: new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]), sign: (data) => sign('sha256', data, privateKey) } },
  RSA: () => { const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 }); const { n, e } = publicKey.export({ format: 'jwk' }); return { cose: new Map([[1, 3], [3, -257], [-1, Buffer.from(n, 'base64url')], [-2, Buffer.from(e, 'base64url')]]), sign: (data) => sign('sha256', data, privateKey) } },
}
class Key {
  constructor(kind = 'P-256') { Object.assign(this, KINDS[kind](), { id: randomBytes(32), count: 0 }) }
  data(site, flags, more = Buffer.alloc(0)) { const count = Buffer.alloc(4); count.writeUInt32BE(this.count); return Buffer.concat([sha(site), Buffer.from([flags]), count, more]) }
  client(type, challenge, change = {}) { return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...change })) }
  make({ challenge, rp, user }, { client, site = rp.id, id = this.id } = {}) {
    this.handle = user.id
    const length = Buffer.alloc(2); length.writeUInt16BE(this.id.length)
    const authData = this.data(site, 0x45, Buffer.concat([Buffer.alloc(16), length, this.id, cbor(this.cose)]))
    return { id: url64(id), rawId: url64(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: url64(this.client('webauthn.create', challenge, client)), attestationObject: url64(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))), transports: ['internal', 'hybrid'] } }
  }
  use({ challenge, rpId }, { client, site = rpId, flags = 5, handle = this.handle, spoil } = {}) {
    const data = this.data(site, flags), said = this.client('webauthn.get', challenge, client)
    const signature = this.sign(Buffer.concat([data, sha(said)]))
    if (spoil) signature[signature.length - 1] ^= 1
    return { id: url64(this.id), rawId: url64(this.id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: url64(said), authenticatorData: url64(data), signature: url64(signature), userHandle: handle } }
  }
}
let last = 0
const person = async () => {
  const email = `key${++last}@example.com`, password = 'a-long-Password-1'
  await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email, password, email_confirm: true } })
  return (await auth('POST', '/token?grant_type=password', { email, password })).json
}
const add = async (session, key, change) => {
  const { json: asked, status, text } = await auth('POST', '/passkeys/registration/options', {}, session.access_token)
  assert.equal(status, 200, text)
  return auth('POST', '/passkeys/registration/verify', { challenge_id: asked.challenge_id, credential: key.make(asked.options, change) }, session.access_token)
}
const enter = async (key, change) => {
  const { json: asked } = await auth('POST', '/passkeys/authentication/options', {})
  return auth('POST', '/passkeys/authentication/verify', { challenge_id: asked.challenge_id, credential: key.use(asked.options, change) })
}
const refused = ({ status, json, text }) => { assert.ok(status >= 400 && status < 500, `${status} ${text}`); assert.equal(json.access_token, undefined) }

before(async () => {
  socket = await start()
  assert.equal((await auth('POST', '/passkeys/authentication/options', {})).status, 404, 'off until switched on')
  for (const wrong of [{ WEBAUTHN_RP_ID: '' }, { WEBAUTHN_RP_ORIGINS: '' }, { WEBAUTHN_RP_ORIGINS: 'http://app.example.com' }, { WEBAUTHN_RP_ORIGINS: 'https://example.com.evil.net' }, { WEBAUTHN_RP_ORIGINS: 'https://app.example.com/page' }]) {
    assert.equal((await settings({ PASSKEY_ENABLED: true, WEBAUTHN_RP_ID: 'example.com', WEBAUTHN_RP_DISPLAY_NAME: 'App', WEBAUTHN_RP_ORIGINS: origin, ...wrong })).status, 400, JSON.stringify(wrong))
  }
  const { status, text } = await settings({ PASSKEY_ENABLED: true, WEBAUTHN_RP_ID: 'example.com', WEBAUTHN_RP_DISPLAY_NAME: 'App', WEBAUTHN_RP_ORIGINS: origin, RATE_LIMIT_VERIFY: 0, RATE_LIMIT_TOKEN_REFRESH: 0, EXTERNAL_ANONYMOUS_USERS_ENABLED: true, DISABLE_SIGNUP: false })
  assert.equal(status, 200, text)
})
after(() => socket.stop())

for (const kind of Object.keys(KINDS)) {
  test(`a passkey with a key of kind ${kind} opens the account it was made in`, async () => {
    const session = await person(), key = new Key(kind)
    const made = await add(session, key)
    assert.equal(made.status, 200, made.text)
    const { status, json, text } = await enter(key)
    assert.equal(status, 200, text)
    assert.equal(json.user.id, session.user.id)
    assert.equal((await auth('GET', '/user', undefined, json.access_token)).json.id, session.user.id)
    const [mine] = (await auth('GET', '/passkeys', undefined, session.access_token)).json
    assert.equal(mine.id, made.json.id)
    assert.ok(mine.last_used_at)
    assert.ok(!('public_key' in mine))
  })
}

test('what was made or signed for something else is refused', async () => {
  const session = await person(), key = new Key()
  for (const change of [{ client: { origin: 'https://evil.example.net' } }, { client: { challenge: url64(randomBytes(32)) } }, { client: { type: 'webauthn.get' } }, { client: { crossOrigin: true } }, { site: 'evil.example.net' }, { id: randomBytes(32) }]) refused(await add(session, new Key(), change))
  assert.equal((await add(session, key)).status, 200)
  for (const change of [{ spoil: true }, { client: { origin: 'https://evil.example.net' } }, { client: { origin: `${origin}.evil.net` } }, { client: { type: 'webauthn.create' } }, { client: { challenge: 'AAAA' } }, { client: { crossOrigin: true } }, { site: 'evil.example.net' }, { flags: 0 }, { handle: url64(randomBytes(16)) }]) refused(await enter(key, change))
  const stranger = new Key(); stranger.id = key.id; stranger.handle = key.handle
  refused(await enter(stranger))
  refused(await enter(new Key()))
  assert.equal((await enter(key)).status, 200)
})

test('a question is answered once, by the one it was put to', async () => {
  const session = await person(), other = await person(), key = new Key()
  const { json: asked } = await auth('POST', '/passkeys/registration/options', {}, session.access_token)
  const body = { challenge_id: asked.challenge_id, credential: key.make(asked.options) }
  refused(await auth('POST', '/passkeys/registration/verify', body, other.access_token))
  assert.equal((await auth('POST', '/passkeys/registration/verify', body, session.access_token)).status, 200)
  refused(await auth('POST', '/passkeys/registration/verify', body, session.access_token))
  const { json: ask } = await auth('POST', '/passkeys/authentication/options', {})
  const answer = { challenge_id: ask.challenge_id, credential: key.use(ask.options) }
  const all = await Promise.all(Array.from({ length: 5 }, () => auth('POST', '/passkeys/authentication/verify', answer)))
  assert.equal(all.filter(({ status }) => status === 200).length, 1)
  // The same key in a second account
  key.count = 0
  refused(await add(other, key))
})

test('a key that counts and goes back is a copy', async () => {
  const session = await person(), key = new Key()
  await add(session, key)
  key.count = 5
  assert.equal((await enter(key)).status, 200)
  refused(await enter(key))
  key.count = 4
  refused(await enter(key))
  key.count = 6
  assert.equal((await enter(key)).status, 200)
})

test('nobody sees, changes or adds passkeys of somebody else', async () => {
  const session = await person(), other = await person(), key = new Key()
  const { json: made } = await add(session, key)
  assert.deepEqual((await auth('GET', '/passkeys', undefined, other.access_token)).json, [])
  for (const method of ['PATCH', 'DELETE']) assert.equal((await auth(method, `/passkeys/${made.id}`, { friendly_name: 'x' }, other.access_token)).status, 404)
  assert.equal((await auth('GET', '/passkeys')).status >= 400, true)
  assert.equal((await auth('PATCH', `/passkeys/${made.id}`, { friendly_name: 'Laptop' }, session.access_token)).json.friendly_name, 'Laptop')
  assert.equal((await socket.send('GET', `/auth/v1/admin/users/${session.user.id}/passkeys`, { headers: socket.anon })).status >= 400, true)
  assert.equal((await socket.send('GET', `/auth/v1/admin/users/${session.user.id}/passkeys`, { headers: socket.service })).json.length, 1)
  assert.equal((await auth('DELETE', `/passkeys/${made.id}`, undefined, session.access_token)).status, 204)
  refused(await enter(key))
  const { json: guest } = await auth('POST', '/signup', {})
  refused(await auth('POST', '/passkeys/registration/options', {}, guest.access_token))
})

test('a banned user, or one that is gone, does not come in', async () => {
  const session = await person(), key = new Key()
  await add(session, key)
  const admin = (method, body) => socket.send(method, `/auth/v1/admin/users/${session.user.id}`, { headers: socket.service, body })
  await admin('PUT', { ban_duration: '24h' })
  refused(await enter(key))
  await admin('PUT', { ban_duration: 'none' })
  assert.equal((await enter(key)).status, 200)
  await admin('DELETE')
  refused(await enter(key))
})

test('nonsense gets a refusal, not a fault', async () => {
  const session = await person()
  for (const credential of [undefined, null, 'x', [], {}, { type: 'public-key', response: {} }, { type: 'public-key', id: 'AAAA', response: { clientDataJSON: 'AAAA' } }, { type: 'public-key', id: ['x'], response: 'x' }]) {
    for (const [path, token] of [['registration', session.access_token], ['authentication', undefined]]) {
      const { json: asked } = await auth('POST', `/passkeys/${path}/options`, {}, token)
      refused(await auth('POST', `/passkeys/${path}/verify`, { challenge_id: asked.challenge_id, credential }, token))
    }
  }
  const key = new Key()
  for (let n = 0; n < 40; n++) {
    const { json: asked } = await auth('POST', '/passkeys/registration/options', {}, session.access_token)
    const credential = key.make(asked.options)
    const bytes = Buffer.from(credential.response.attestationObject, 'base64url')
    credential.response.attestationObject = url64(n % 2 ? bytes.subarray(0, 1 + Math.floor(Math.random() * (bytes.length - 1))) : bytes.map((byte, at) => (at < 40 || Math.random() > 0.05 ? byte : Math.random() * 256)))
    const { status, text } = await auth('POST', '/passkeys/registration/verify', { challenge_id: asked.challenge_id, credential }, session.access_token)
    assert.ok(status < 500, text)
  }
})
