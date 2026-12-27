import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { claimsOf, mailbox, owner, start, token } from './harness.mjs'

let socket, ann, ben, mail
const auth = (method, path, options = {}) => socket.send(method, `/auth/v1/${path}`, { ...options, headers: { ...socket.anon, ...options.headers } })
const settings = async (body) => {
  const login = await socket.signIn()
  const { status, text } = await login.as('PATCH', '/api/platform/auth/default/config', { body })
  assert.equal(status, 200, text)
}

before(async () => {
  socket = await start()
  mail = await mailbox()
  await settings({ DISABLE_SIGNUP: false, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_ADMIN_EMAIL: 'app@example.com', SMTP_SENDER_NAME: 'Test app', SITE_URL: 'https://app.example.com', URI_ALLOW_LIST: 'https://app.example.com/**' })
  ;[ann, ben] = [await socket.user('ann@example.com'), await socket.user('ben@example.com')]
  await socket.sql(`create table public.notes (id serial primary key, owner uuid default auth.uid(), body text); create policy "own" on public.notes for all to authenticated using (owner = auth.uid());
    insert into public.notes (owner, body) values ('${ben.id}', 'of ben')`)
})
after(() => {
  mail.close()
  socket.stop()
})

describe('tokens', () => {
  test('a forged, changed or old token is refused', async () => {
    const good = claimsOf(ann.jwt)
    const [head, body, end] = ann.jwt.split('.')
    const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const bad = {
      'no signature': `${head}.${body}.`,
      'two parts': `${head}.${body}`,
      'alg none': `${b64({ alg: 'none', typ: 'JWT' })}.${body}.`,
      'alg None': `${b64({ alg: 'None' })}.${body}.${end}`,
      'another secret': token(good, 'another secret'),
      'an empty secret': token(good, ''),
      'its own key as secret': token(good, socket.project.anon_key),
      'other claims, old signature': `${head}.${b64({ ...good, sub: ben.id })}.${end}`,
      'service role, old signature': `${head}.${b64({ ...good, role: 'service_role' })}.${end}`,
      'alg HS512 named': token(good, socket.project.jwt_secret, { alg: 'HS512', typ: 'JWT' }),
      'alg RS256 named': token(good, socket.project.jwt_secret, { alg: 'RS256', typ: 'JWT' }),
      'a key of its own in the header': token(good, 'x', { alg: 'HS256', jwk: { kty: 'oct', k: 'eA' } }),
      'over': token({ ...good, exp: 1000 }, socket.project.jwt_secret),
      'not yet': token({ ...good, nbf: Math.floor(Date.now() / 1000) + 3600 }, socket.project.jwt_secret),
      'no text': 'x.y.z',
    }
    for (const [name, jwt] of Object.entries(bad)) {
      const { status, text } = await socket.send('GET', '/rest/v1/notes', { headers: socket.as(jwt) })
      assert.equal(status, 401, `${name}: ${text}`)
      assert.ok((await socket.send('GET', '/auth/v1/user', { headers: socket.as(jwt) })).status >= 401, name)
    }
  })

  test('a role that is not one of the three gets nothing', async () => {
    for (const role of ['postgres', 'supabase_admin', 'root', '', 'anon; service_role', ['service_role'], null, 1]) {
      const { json } = await socket.send('GET', '/rest/v1/notes', { headers: socket.as(socket.sign({ sub: ben.id, role })) })
      assert.ok(!Array.isArray(json) || json.length === 0, JSON.stringify(role))
    }
  })

  test('without a key there is no answer, and the key must be the project’s', async () => {
    for (const path of ['/rest/v1/notes', '/storage/v1/bucket', '/socket/v1/admin/schema']) {
      assert.equal((await socket.send('GET', path)).status, 401, path)
      assert.equal((await socket.send('GET', path, { headers: { apikey: 'nonsense' } })).status, 401, path)
    }
  })

  test("the owner's ways are shut for visitors and users", async () => {
    for (const who of [socket.anon, ann.headers]) {
      for (const [method, path] of [['GET', '/auth/v1/admin/users'], ['POST', '/auth/v1/admin/users'], ['DELETE', `/auth/v1/admin/users/${ben.id}`], ['POST', '/auth/v1/invite'], ['POST', '/auth/v1/admin/generate_link'], ['POST', '/socket/v1/admin/schema/apply'], ['GET', '/socket/v1/admin/export'], ['GET', '/socket/v1/admin/rows?table=notes'], ['POST', '/socket/v1/admin/import'], ['GET', '/socket/v1/admin/settings']]) {
        const { status, text } = await socket.send(method, path, { headers: who, body: method === 'POST' ? { email: 'x@example.com', sql: 'select 1' } : undefined })
        assert.ok([401, 403].includes(status), `${method} ${path}: ${status} ${text}`)
      }
    }
    assert.equal((await socket.send('GET', '/auth/v1/admin/users', { headers: socket.service })).json.users.length, 2)
  })
})

describe('sessions', () => {
  test('a used refresh token ends the session when somebody tries it later', async () => {
    const { json: first } = await auth('POST', 'token?grant_type=password', { body: { email: ann.email, password: ann.password } })
    const { json: second } = await auth('POST', 'token?grant_type=refresh_token', { body: { refresh_token: first.refresh_token } })
    const { json: third } = await auth('POST', 'token?grant_type=refresh_token', { body: { refresh_token: second.refresh_token } })
    assert.ok(third.access_token)
    await new Promise((r) => setTimeout(r, 11_500))
    assert.equal((await auth('POST', 'token?grant_type=refresh_token', { body: { refresh_token: first.refresh_token } })).status, 400)
    assert.equal((await auth('POST', 'token?grant_type=refresh_token', { body: { refresh_token: third.refresh_token } })).status, 400, 'the whole session is over')
  })

  test('signing out ends it for good', async () => {
    const { json } = await auth('POST', 'token?grant_type=password', { body: { email: ann.email, password: ann.password } })
    assert.equal((await auth('POST', 'logout', { headers: socket.as(json.access_token) })).status, 204)
    assert.equal((await auth('POST', 'token?grant_type=refresh_token', { body: { refresh_token: json.refresh_token } })).status, 400)
    assert.ok((await auth('GET', 'user', { headers: socket.as(json.access_token) })).status >= 401)
  })

  test('nobody makes themselves more than they are', async () => {
    const cat = await socket.user('cat@example.com')
    await auth('PUT', 'user', { headers: cat.headers, body: { role: 'service_role', app_metadata: { admin: true }, is_super_admin: true, id: ben.id, data: { fine: true } } })
    const { json } = await auth('GET', 'user', { headers: cat.headers })
    assert.equal(json.role, 'authenticated')
    assert.equal(json.app_metadata.admin, undefined)
    assert.equal(json.id, cat.id)
    assert.equal(json.user_metadata.fine, true)
    const signed = await auth('POST', 'signup', { body: { email: 'eve@example.com', password: 'a-long-password', role: 'service_role', app_metadata: { admin: true }, email_confirm: true, data: { x: 1 } } })
    assert.equal(signed.status, 200, signed.text)
    assert.equal(signed.json.access_token, undefined, 'the address is not confirmed yet')
    assert.equal((signed.json.user ?? signed.json).app_metadata.admin, undefined)
  })
})

describe('mail', () => {
  test('the link of a sign-up mail works once, and leads only where the owner allows', async () => {
    await auth('POST', `signup?redirect_to=${encodeURIComponent('https://evil.example.net/steal')}`, { body: { email: 'new@example.com', password: 'a-long-password' } })
    const letter = await mail.to('new@example.com')
    assert.ok(letter, 'a mail arrived')
    assert.match(letter.raw, /^From: .*app@example\.com/im)
    assert.doesNotMatch(letter.text, /evil\.example\.net/)
    const link = new URL(letter.text.match(/href="([^"]*\/auth\/v1\/verify[^"]*)"/)[1].replaceAll('&amp;', '&'))
    const opened = await socket.send('GET', link.pathname + link.search)
    assert.equal(opened.status, 303)
    assert.match(opened.headers.get('location'), /^https:\/\/app\.example\.com\/?.*access_token=/)
    assert.match((await socket.send('GET', link.pathname + link.search)).headers.get('location'), /error/)
    link.searchParams.set('redirect_to', 'https://evil.example.net/')
    assert.doesNotMatch((await socket.send('GET', link.pathname + link.search)).headers.get('location'), /^https:\/\/evil/)
  })

  test('addresses that only look allowed are not', async () => {
    for (const to of ['https://app.example.com.evil.net/', 'https://app.example.com@evil.net/', '//evil.net', 'https:evil.net', 'javascript:alert(1)', 'https://evil.net/https://app.example.com/', 'https://app.example.com\\@evil.net/', 'data:text/html,x', 'javascript://app.example.com/%0aalert(1)', 'ftp://app.example.com/', 'https://app.example.com%2f@evil.net']) {
      await auth('POST', `recover?redirect_to=${encodeURIComponent(to)}`, { body: { email: 'new@example.com' } })
      const { headers } = await socket.send('GET', `/auth/v1/verify?type=recovery&token=nonsense&redirect_to=${encodeURIComponent(to)}`)
      const place = new URL(headers.get('location'))
      assert.equal(place.host, 'app.example.com', to)
      assert.match(place.protocol, /^https?:$/, to)
    }
    await mail.to('new@example.com')
  })

  test('a mail cannot be given extra lines', async () => {
    for (const email of ['a@example.com\r\nBcc: b@example.com', 'a@example.com, b@example.com', 'a@example.com%0ABcc:b@example.com', '"a\r\nBcc: b"@example.com']) {
      const { status } = await auth('POST', 'signup', { body: { email, password: 'a-long-password' } })
      assert.ok(status >= 400 && status < 500, email)
    }
    assert.equal(await mail.to('b@example.com', 300), null)
  })

  test('asking for a new password says the same for an address nobody has', async () => {
    const known = await auth('POST', 'recover', { body: { email: ann.email } })
    const nobody = await auth('POST', 'recover', { body: { email: 'nobody@example.com' } })
    assert.deepEqual([known.status, known.json], [nobody.status, nobody.json])
    const wrong = await auth('POST', 'token?grant_type=password', { body: { email: ann.email, password: 'wrong password' } })
    const none = await auth('POST', 'token?grant_type=password', { body: { email: 'nobody@example.com', password: 'wrong password' } })
    assert.deepEqual([wrong.status, wrong.json], [none.status, none.json])
    assert.equal(await mail.to('nobody@example.com', 300), null)
  })

  test('codes cannot be tried one after the other', async () => {
    await auth('POST', 'otp', { body: { email: ben.email, create_user: false } })
    const code = (await mail.to(ben.email)).text.match(/\b(\d{6})\b/)?.[1]
    assert.ok(code)
    let refused = 0
    for (let n = 0; n < 30 && !refused; n++) {
      const { status } = await auth('POST', 'verify', { body: { type: 'email', email: ben.email, token: String((Number(code) + n + 1) % 1_000_000).padStart(6, '0') } })
      assert.ok(status >= 400)
      if (status === 429) refused = n
    }
    const right = await auth('POST', 'verify', { body: { type: 'email', email: ben.email, token: code } })
    assert.ok(refused > 0 || right.status >= 400, 'after many wrong codes the right one is worth nothing')
  })
})

describe('the dashboard login', () => {
  test('is not found by trying passwords', async () => {
    let refused = false
    for (let n = 0; n < 25 && !refused; n++) refused = (await socket.signIn(owner.username, `guess number ${n}`)).status === 429
    assert.ok(refused)
  })
})
