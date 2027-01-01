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

// timing.test.mjs measures the time. Here is what the work for it must leave alone.
test('who signs up with an address that is taken changes nothing', async () => {
  await settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port) })
  const made = await socket.sql(`create table public.profiles (id uuid primary key references auth.users (id) on delete cascade, email text);
    create function public.welcome() returns trigger language plpgsql security definer set search_path = '' as $$ begin
      if new.email like '%@refused.example.com' then raise exception 'not you'; end if;
      insert into public.profiles (id, email) values (new.id, new.email); return new; end $$;
    create trigger welcome after insert on auth.users for each row execute function public.welcome();`)
  assert.equal(made.status, 200, made.text)
  const boss = await socket.signIn()
  const read = async (query) => (await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query } })).json
  const count = async () => (await read(`select (select count(*) from auth.users) as users, (select count(*) from auth.identities) as identities, (select count(*) from public.profiles) as profiles,
    (select count(*) from auth.audit_log_entries where payload ->> 'action' = 'user_signedup') as joined, (select count(*) from auth.audit_log_entries where payload ->> 'action' = 'user_repeated_signup') as again`))[0]
  const one = async (email) => await read(`select encrypted_password, raw_user_meta_data, email_confirmed_at from auth.users where email = '${email}'`)
  const who = await people()
  const [before, member] = [await count(), await one(who.member)]
  for (const kind of ['member', 'banned', 'waiting']) {
    assert.equal((await auth('signup', { email: who[kind], password: 'another-Password-2', data: { name: 'Mallory' } })).status, 200, kind)
    assert.equal((await auth('otp', { email: who[kind], data: { name: 'Mallory' } })).status, 200, kind)
  }
  const after = await count()
  assert.deepEqual({ ...after, again: 0 }, { ...before, again: 0 })
  assert.equal(Number(after.again) - Number(before.again), 3)
  assert.deepEqual(await one(who.member), member)
  assert.equal((await auth('token?grant_type=password', { email: who.member, password })).status, 200)
  // Somebody new does join, with what the trigger makes
  assert.equal((await auth('signup', { email: who.nobody, password })).status, 200)
  const joined = await count()
  assert.deepEqual(['users', 'identities', 'profiles', 'joined'].map((key) => Number(joined[key]) - Number(after[key])), [1, 1, 1, 1])
})

test('a trigger or a hook that refuses an address says nothing about who has an account', async () => {
  // They were here before the rule
  assert.equal((await socket.sql('alter table auth.users disable trigger welcome')).status, 200)
  const there = { confirmed: 'old1@refused.example.com', waiting: 'old2@refused.example.com' }
  for (const [kind, email] of Object.entries(there)) assert.equal((await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email, password, email_confirm: kind === 'confirmed' } })).status, 200)
  assert.equal((await socket.sql('alter table auth.users enable trigger welcome')).status, 200)
  const refused = await auth('signup', { email: 'new@refused.example.com', password })
  assert.equal(refused.status, 500)
  for (const email of Object.values(there)) assert.equal(shape(await auth('signup', { email, password })), shape(refused), email)
  // They can still sign in
  assert.equal((await auth('otp', { email: there.confirmed })).status, 200)
  assert.ok(await mail.to(there.confirmed))
  assert.equal((await socket.sql('drop trigger welcome on auth.users')).status, 200)

  assert.equal((await socket.sql(`create function public.only_ours(event jsonb) returns jsonb language plpgsql as $$ begin
    if event -> 'user' ->> 'email' like '%@refused.example.com' then return '{"error": {"http_code": 403, "message": "Ours only"}}'::jsonb; end if; return '{}'::jsonb; end $$;
    grant execute on function public.only_ours to supabase_auth_admin;`)).status, 200)
  await settings({ HOOK_BEFORE_USER_CREATED_ENABLED: true, HOOK_BEFORE_USER_CREATED_URI: 'pg-functions://postgres/public/only_ours' })
  const no = await auth('signup', { email: 'new2@refused.example.com', password })
  assert.equal(no.status, 403, no.text)
  await settings({ SMTP_MAX_FREQUENCY: 0 })
  for (const email of Object.values(there)) assert.equal(shape(await auth('signup', { email, password })), shape(no), email)
  assert.equal((await auth('otp', { email: there.confirmed })).status, 200)
  await settings({ HOOK_BEFORE_USER_CREATED_ENABLED: false, SMTP_MAX_FREQUENCY: 60 })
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

test('a setting that this edition does not know is refused, not forgotten', async () => {
  const { status, text } = await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body: { EXTERNAL_NOBODY_ENABLED: true } })
  assert.equal(status, 400)
  assert.match(text, /not in this edition yet/i)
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
