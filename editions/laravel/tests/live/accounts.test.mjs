// Nobody learns from a mail that they ask for who has an account here: not from the answer, not from
// a refusal, not from the time it takes, also when no mail can be sent.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { mailbox, start } from './harness.mjs'

let socket, mail, stuck
const auth = (path, body) => socket.send('POST', `/auth/v1/${path}`, { headers: socket.anon, body })
const settings = async (body) => {
  const { status, text } = await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body })
  assert.equal(status, 200, text)
}
const password = 'a-long-Password-1'
let last = 0
/** Addresses nobody has asked about yet: of a confirmed user, one who never confirmed, a banned one, and nobody */
const people = async (kinds = ['member', 'waiting', 'banned']) => {
  const n = ++last
  const make = async (kind, more) => {
    const { status, text } = await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email: `${kind}${n}@example.com`, password, ...more } })
    assert.equal(status, 200, text)
    return `${kind}${n}@example.com`
  }
  const states = { member: { email_confirm: true }, waiting: {}, banned: { email_confirm: true, ban_duration: '24h' } }
  return { ...Object.fromEntries(await Promise.all(kinds.map(async (kind) => [kind, await make(kind, states[kind])]))), nobody: `nobody${n}@example.com` }
}
/** An answer without what differs from one account to the next. Supabase leaves "identities" empty for an address that is taken, and apps go by it. */
const shape = ({ status, json }) => JSON.stringify([status, json], (name, value) => (['id', 'email', 'sub'].includes(name) || /_(at)$/.test(name) ? typeof value : name === 'identities' || name === 'user_metadata' ? '…' : value))

before(async () => {
  socket = await start()
  mail = await mailbox()
  // A mail server that takes a call and says nothing for a while
  stuck = createServer((line) => setTimeout(() => line.destroy(), 1500).unref())
  await new Promise((done) => stuck.listen(0, '127.0.0.1', done))
  await settings({ DISABLE_SIGNUP: false, MAILER_AUTOCONFIRM: false, SITE_URL: 'https://app.example.com', RATE_LIMIT_EMAIL_SENT: 0, RATE_LIMIT_OTP: 0 })
})
after(() => {
  mail.close()
  stuck.close()
  socket.stop()
})

const asked = {
  'recover': (email) => ['recover', { email }],
  'otp': (email) => ['otp', { email }],
  'signup': (email) => ['signup', { email, password }],
  'resend a confirmation': (email) => ['resend', { type: 'signup', email }],
  'resend a change': (email) => ['resend', { type: 'email_change', email }],
}

for (const [state, port] of Object.entries({ 'without a mail server': () => null, 'with one that is down': () => 1, 'with one that hangs': () => stuck.address().port, 'with one that works': () => mail.port })) {
  describe(state, () => {
    before(async () => settings(port() === null ? { SMTP_HOST: '' } : { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port()), SMTP_ADMIN_EMAIL: 'app@example.com' }))
    for (const [name, request] of Object.entries(asked)) {
      test(`${name} answers everybody the same`, async () => {
        const who = await people()
        const answers = {}
        const times = {}
        for (const [kind, email] of Object.entries(who)) {
          const began = performance.now()
          const first = await auth(...request(email))
          times[kind] = performance.now() - began
          answers[kind] = [first, await auth(...request(email)), await auth(request(email)[0], { ...request(email)[1], code_challenge: 'short', code_challenge_method: 's256' })].map(shape)
        }
        for (const kind of ['member', 'waiting', 'banned']) assert.deepEqual(answers[kind], answers.nobody, kind)
        assert.match(answers.nobody[0], /^\[200,/)
        assert.match(answers.nobody[1], /^\[429,.*over_email_send_rate_limit/)
        if (state === 'with one that hangs') assert.ok(Object.values(times).every((time) => time < 1000), JSON.stringify(times))
      })
    }
  })
}

test('the mails still go out, to those who have an account', async () => {
  const who = await people()
  for (const email of Object.values(who)) await auth('recover', { email })
  assert.match((await mail.to(who.member)).text, /recovery/)
  assert.ok(await mail.to(who.waiting))
  assert.equal(await mail.to(who.nobody, 300), null)
})

test('the owner reads in the log why a mail did not go out', async () => {
  await settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: '1' })
  const { member } = await people()
  await auth('recover', { email: member })
  let found
  for (const until = Date.now() + 5000; !found && Date.now() < until; await new Promise((r) => setTimeout(r, 100))) {
    found = (await (await socket.signIn()).as('GET', '/api/platform/projects/default/logs')).text.includes('A mail could not be sent') || (await socket.sql('select 1')).status !== 200
  }
  assert.ok(found)
  const invited = await socket.send('POST', '/auth/v1/invite', { headers: socket.service, body: { email: 'new@example.com' } })
  assert.equal(invited.status, 500, 'the owner is told at once')
})

test('no answer takes clearly longer for those who have an account', async () => {
  await settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port) })
  const middle = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)]
  for (const [name, request] of Object.entries(asked)) {
    const times = { member: [], nobody: [] }
    for (let round = 0; round < 8; round++) {
      const who = await people(['member'])
      for (const kind of round % 2 ? ['member', 'nobody'] : ['nobody', 'member']) {
        const began = performance.now()
        await auth(...request(who[kind]))
        times[kind].push(performance.now() - began)
      }
    }
    const [member, nobody] = [middle(times.member), middle(times.nobody)]
    if (process.env.SHOW) console.log(name, member.toFixed(1), nobody.toFixed(1))
    assert.ok(Math.abs(member - nobody) < 60, `${name}: ${member} ms with an account, ${nobody} ms without`)
  }
})

test('each address may ask only so often', async () => {
  await settings({ RATE_LIMIT_OTP: 3, RATE_LIMIT_VERIFY: 3, RATE_LIMIT_TOKEN_REFRESH: 3 })
  const again = async (path, body) => {
    const seen = []
    for (let n = 0; n < 5; n++) seen.push((await socket.send('POST', `/auth/v1/${path}`, { headers: { ...socket.anon, 'x-forwarded-for': `9.9.9.${n}`, 'cf-connecting-ip': `9.9.9.${n}` }, body: body(n) })).status)
    return seen.join(' ')
  }
  assert.equal(await again('recover', (n) => ({ email: `limit${n}@example.com` })), '200 200 200 429 429')
  assert.equal(await again('verify', (n) => ({ type: 'email', email: 'a@example.com', token: `00000${n}` })), '403 403 403 429 429')
  assert.equal(await again('token?grant_type=refresh_token', () => ({ refresh_token: 'none' })), '400 400 400 429 429')
  await settings({ RATE_LIMIT_OTP: 0, RATE_LIMIT_VERIFY: 0, RATE_LIMIT_TOKEN_REFRESH: 0 })
})

test('with a captcha nobody gets by without solving it', async () => {
  assert.equal((await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body: { SECURITY_CAPTCHA_ENABLED: true } })).status, 400, 'it needs its secret')
  await settings({ SECURITY_CAPTCHA_ENABLED: true, SECURITY_CAPTCHA_PROVIDER: 'turnstile', SECURITY_CAPTCHA_SECRET: 'a-secret' })
  const { member } = await people(['member'])
  for (const [name, request] of Object.entries({ ...asked, 'a password': (email) => ['token?grant_type=password', { email, password }], 'anonymous': () => ['signup', {}] })) {
    const [path, body] = request(member)
    for (const token of [undefined, '', ' ', ['x'], { a: 1 }]) {
      const { status, json } = await auth(path, { ...body, gotrue_meta_security: { captcha_token: token } })
      assert.deepEqual([status, json.error_code ?? json.code], [400, 'captcha_failed'], name)
    }
  }
  await settings({ SECURITY_CAPTCHA_ENABLED: false })
  assert.equal((await auth('token?grant_type=password', { email: member, password })).status, 200)
})

test('what does nothing here yet cannot be switched on', async () => {
  for (const name of ['OAUTH_SERVER_ENABLED', 'EXTERNAL_WEB3_SOLANA_ENABLED']) {
    const { status, text } = await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body: { [name]: true } })
    assert.equal(status, 400, name)
    assert.match(text, /not in this edition yet/i)
  }
})

test('the dashboard takes away the second step of somebody who lost it', async () => {
  const ann = await socket.user('lost@example.com')
  const factor = await socket.send('POST', '/auth/v1/factors', { headers: ann.headers, body: { factor_type: 'totp', friendly_name: 'phone' } })
  assert.equal(factor.status, 200, factor.text)
  const factors = async () => (await socket.send('GET', `/auth/v1/admin/users/${ann.id}/factors`, { headers: socket.service })).json.length
  assert.equal(await factors(), 1)
  assert.equal((await (await socket.signIn()).as('DELETE', `/api/platform/auth/default/users/${ann.id}/factors`)).status, 200)
  assert.equal(await factors(), 0)
})
