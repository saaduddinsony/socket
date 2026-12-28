// Sign-in by phone, the second step by phone, the hooks of an app's own, and mails about changes
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { after, before, describe, test } from 'node:test'
import { claimsOf, db, mailbox, start } from './harness.mjs'

let socket, mail, stand, sent, answer, hooks, hookSays
const secret = 'v1,whsec_' + Buffer.from('a secret that is long enough 123').toString('base64')
const password = 'a-long-Password-1'
const auth = (method, path, body, headers = {}) => socket.send(method, `/auth/v1/${path}`, { headers: { ...socket.anon, ...headers }, body })
const patch = async (body) => (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body })
const settings = async (body) => {
  const { status, text } = await patch(body)
  assert.equal(status, 200, text)
}
const ok = ({ status, json, text }) => {
  assert.equal(status, 200, text)
  return json
}
const fails = ({ status, json, text }, wanted, code) => assert.deepEqual([status, json?.error_code], [wanted, code], text)
const until = async (look) => {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) if (look()) return look()
  return look()
}
/** The code in the newest text to a number */
const codeFor = async (phone) => {
  const found = await until(() => sent.findLast(({ form }) => (form.To ?? form.to ?? form.numbers ?? form.recipients ?? '').endsWith(phone)))
  assert.ok(found, `no text for ${phone}`)
  sent.splice(sent.indexOf(found), 1)
  return (found.form.Body ?? found.form.text ?? found.form.message ?? found.form.body).match(/\d{6,}/)[0]
}
/** What the database itself holds, which the SQL editor does not show */
const stored = (table) => {
  const code = `$at = parse_url($argv[1]); $db = new PDO(($at['scheme'] === 'mysql' ? 'mysql' : 'pgsql').":host={$at['host']};port={$at['port']};dbname=".substr($at['path'], 1), $at['user'], urldecode($at['pass']), [PDO::ATTR_ERRMODE => 2]);
    $name = $at['scheme'] === 'mysql' ? $db->query("select table_name from information_schema.tables where table_schema = database() and table_name like '%auth\\_\\_{$argv[2]}'")->fetchColumn() : "auth.{$argv[2]}";
    echo json_encode($db->query("select * from {$name}")->fetchAll(PDO::FETCH_NUM));`
  const { stdout, stderr } = spawnSync('php', ['-r', code, db.href, table], { encoding: 'utf8' })
  assert.match(stdout, /^\[/, stdout + stderr)
  return stdout
}
/** Whoever reads the database could try all codes, if what is kept followed from the code and the rest of the row alone */
const guessable = (text, code, ...of) => text.includes(code) || of.some((one) => text.includes(createHash('sha256').update(`${one}|${code}`).digest('hex')))
const bearer = (session) => ({ authorization: `Bearer ${session.access_token}` })
let last = 15550100000
const number = () => String(++last)
const member = async (phone = number()) => {
  ok(await auth('POST', 'otp', { phone }))
  return { phone, ...ok(await auth('POST', 'verify', { type: 'sms', phone, token: await codeFor(phone) })) }
}

before(async () => {
  sent = []
  hooks = []
  answer = () => [200, { sid: 'SM1', status: 'queued' }]
  hookSays = () => [200, {}]
  stand = createServer(async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    let said
    if (request.url.startsWith('/hook/')) {
      const event = JSON.parse(body)
      hooks.push({ name: request.url.slice(6), event, body, headers: request.headers })
      said = hookSays(request.url.slice(6), event)
    } else {
      const form = Object.fromEntries(new URLSearchParams(body))
      const item = { url: request.url, form, authorization: request.headers.authorization }
      said = answer(item)
      if (said[0] < 300) sent.push(item)
    }
    response.writeHead(said[0], { 'content-type': 'application/json' }).end(JSON.stringify(said[1]))
  })
  await new Promise((done) => stand.listen(0, '127.0.0.1', done))
  process.env.SOCKET_SMS_URL = `http://127.0.0.1:${stand.address().port}`
  mail = await mailbox()
  socket = await start({ inside: `localhost 127.0.0.1:${stand.address().port}` })
  await settings({ DISABLE_SIGNUP: false, SITE_URL: 'https://app.example.com', RATE_LIMIT_OTP: 0, RATE_LIMIT_VERIFY: 0, RATE_LIMIT_EMAIL_SENT: 0, SMTP_MAX_FREQUENCY: 0,
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_ADMIN_EMAIL: 'app@example.com' })
})
after(() => {
  delete process.env.SOCKET_SMS_URL
  mail.close()
  stand.close()
  socket.stop()
})

const twilio = { SMS_PROVIDER: 'twilio', SMS_TWILIO_ACCOUNT_SID: 'AC1', SMS_TWILIO_AUTH_TOKEN: 'word', SMS_TWILIO_MESSAGE_SERVICE_SID: 'MG1' }

describe('settings', () => {
  test('phones cannot be switched on before there is a way to send texts', async () => {
    fails(await auth('POST', 'otp', { phone: '15550001' }), 400, 'phone_provider_disabled')
    for (const body of [{ EXTERNAL_PHONE_ENABLED: true }, { MFA_PHONE_ENROLL_ENABLED: true }, { EXTERNAL_PHONE_ENABLED: true, ...twilio, SMS_TWILIO_MESSAGE_SERVICE_SID: '' }, { EXTERNAL_PHONE_ENABLED: true, SMS_PROVIDER: 'pigeon' },
      { EXTERNAL_PHONE_ENABLED: true, ...twilio, SMS_TEMPLATE: 'Hello' }, { SMS_TEMPLATE: '{{ .Code }} {{ .Secret }}' }, { SMS_TEST_OTP: 'one=two' }, { SMS_TEST_OTP_VALID_UNTIL: 'sometime' }]) {
      const { status, text } = await patch(body)
      assert.equal(status, 400, JSON.stringify(body) + text)
    }
    await settings({ EXTERNAL_PHONE_ENABLED: true, ...twilio, SMS_MAX_FREQUENCY: 0, RATE_LIMIT_SMS_SENT: 0, SMS_TEMPLATE: 'Your code: {{ .Code }}' })
    const shown = (await (await socket.signIn()).as('GET', '/api/platform/auth/default/config')).json
    assert.deepEqual([shown.EXTERNAL_PHONE_ENABLED, shown.SMS_TWILIO_ACCOUNT_SID, shown.SMS_TWILIO_AUTH_TOKEN], [true, 'AC1', ''])
    assert.equal((await patch({ SMS_PROVIDER: '' })).status, 400, 'and not taken away while phones are on')
    const open = ok(await auth('GET', 'settings'))
    assert.deepEqual([open.external.phone, open.phone_autoconfirm, open.sms_provider], [true, false, 'twilio'])
  })
  test('a hook needs an address and a secret', async () => {
    for (const body of [{ HOOK_SEND_SMS_ENABLED: true }, { HOOK_SEND_SMS_ENABLED: true, HOOK_SEND_SMS_URI: 'https://example.com/x' }, { HOOK_SEND_EMAIL_ENABLED: true, HOOK_SEND_EMAIL_URI: 'ftp://example.com/x' },
      { HOOK_SEND_EMAIL_URI: 'pg-functions://postgres/public' }, { HOOK_SEND_EMAIL_SECRETS: 'short' }]) {
      const { status, text } = await patch(body)
      assert.equal(status, 400, JSON.stringify(body) + text)
    }
  })
})

describe('sign-in with a code', () => {
  test('makes an account, signs in, and works once', async () => {
    const phone = number()
    const first = ok(await auth('POST', 'otp', { phone: `+${phone.slice(0, 1)} (${phone.slice(1, 4)}) ${phone.slice(4)}`, data: { name: 'Ann' } }))
    assert.equal(first.message_id, 'SM1')
    const [text] = sent
    assert.equal(text.url, '/api.twilio.com/2010-04-01/Accounts/AC1/Messages.json')
    assert.deepEqual([text.form.To, text.form.From, text.authorization], [`+${phone}`, 'MG1', 'Basic ' + Buffer.from('AC1:word').toString('base64')])
    assert.match(text.form.Body, /^Your code: \d{6}$/)
    const token = await codeFor(phone)
    const kept = stored('one_time_tokens')
    assert.ok(kept.includes(phone) && !guessable(kept, token, phone, `+${phone}`), kept)
    fails(await auth('POST', 'verify', { type: 'sms', phone, token: token === '000000' ? '111111' : '000000' }), 403, 'otp_expired')
    fails(await auth('POST', 'verify', { type: 'sms', phone: number(), token }), 403, 'otp_expired')
    fails(await auth('POST', 'verify', { type: 'phone_change', phone, token }), 403, 'otp_expired')
    fails(await auth('POST', 'verify', { type: 'email', phone, token }), 400, 'validation_failed')
    const session = ok(await auth('POST', 'verify', { type: 'sms', phone, token }))
    assert.equal(session.user.phone, phone)
    assert.ok(session.user.phone_confirmed_at)
    assert.deepEqual([session.user.app_metadata, session.user.user_metadata.name, session.user.identities.map((i) => i.provider)], [{ provider: 'phone', providers: ['phone'] }, 'Ann', ['phone']])
    const claims = claimsOf(session.access_token)
    assert.deepEqual([claims.phone, claims.email, claims.amr[0].method, claims.aal], [phone, '', 'otp', 'aal1'])
    fails(await auth('POST', 'verify', { type: 'sms', phone, token }), 403, 'otp_expired')
    assert.equal((await member(phone)).user.id, session.user.id, 'the same account the next time')
  })
  test('makes no account when the app or the owner does not want that', async () => {
    fails(await auth('POST', 'otp', { phone: number(), create_user: false }), 422, 'otp_disabled')
    await settings({ DISABLE_SIGNUP: true })
    fails(await auth('POST', 'otp', { phone: number() }), 422, 'signup_disabled')
    fails(await auth('POST', 'signup', { phone: number(), password }), 422, 'signup_disabled')
    await settings({ DISABLE_SIGNUP: false })
    for (const phone of ['12', 'abc', '+0123456789', '1'.repeat(20), ['15550001111'], { a: 1 }]) assert.equal((await auth('POST', 'otp', { phone })).status, 400, JSON.stringify(phone))
    assert.equal(sent.length, 0)
  })
  test('a code ends after its time and after some wrong tries', async () => {
    const phone = number()
    ok(await auth('POST', 'otp', { phone }))
    const token = await codeFor(phone)
    const wrong = String((Number(token) + 1) % 1e6).padStart(6, '0')
    for (let i = 0; i < 10; i++) fails(await auth('POST', 'verify', { type: 'sms', phone, token: wrong }), 403, 'otp_expired')
    fails(await auth('POST', 'verify', { type: 'sms', phone, token }), 403, 'otp_expired')
    await settings({ SMS_OTP_EXP: 1 })
    const other = number()
    ok(await auth('POST', 'otp', { phone: other }))
    const late = await codeFor(other)
    await new Promise((r) => setTimeout(r, 11_000))
    fails(await auth('POST', 'verify', { type: 'sms', phone: other, token: late }), 403, 'otp_expired')
    await settings({ SMS_OTP_EXP: 60 })
  })
  test('one number does not get text after text, and all of them together only as many as the owner pays for', async () => {
    await settings({ SMS_MAX_FREQUENCY: 60 })
    const phone = number()
    ok(await auth('POST', 'otp', { phone }))
    const again = await auth('POST', 'otp', { phone })
    fails(again, 429, 'over_sms_send_rate_limit')
    assert.ok(Number(again.headers.get('retry-after')) > 0)
    fails(await auth('POST', 'signup', { phone, password }), 429, 'over_sms_send_rate_limit')
    fails(await auth('POST', 'resend', { type: 'sms', phone }), 429, 'over_sms_send_rate_limit')
    await settings({ SMS_MAX_FREQUENCY: 0, RATE_LIMIT_SMS_SENT: 1 })
    const asked = []
    for (let i = 0; i < 3; i++) asked.push((await auth('POST', 'otp', { phone: number() })).status)
    assert.deepEqual(asked.slice(-2), [429, 429])
    await settings({ RATE_LIMIT_SMS_SENT: 0 })
    sent.length = 0
  })
  test('a service that fails is told in plain words, and only the log says why', async () => {
    answer = () => [400, { message: `The number +15551234567 is not one we know` }]
    const failed = await auth('POST', 'otp', { phone: number() })
    fails(failed, 422, 'sms_send_failed')
    assert.doesNotMatch(failed.text, /not one we know|AC1/)
    answer = () => [200, { sid: 'SM1', status: 'queued' }]
  })
  test('a banned user gets no text', async () => {
    const ann = await member()
    ok(await socket.send('PUT', `/auth/v1/admin/users/${ann.user.id}`, { headers: socket.service, body: { ban_duration: '24h' } }))
    ok(await auth('POST', 'otp', { phone: ann.phone }))
    assert.equal(sent.length, 0)
  })
})

describe('sign-up with a password', () => {
  test('asks for the code first, and then takes the password', async () => {
    const phone = number()
    const user = ok(await auth('POST', 'signup', { phone, password, data: { name: 'Bo' } }))
    assert.deepEqual([user.phone, user.phone_confirmed_at, user.access_token], [phone, undefined, undefined])
    fails(await auth('POST', 'token?grant_type=password', { phone, password }), 400, 'phone_not_confirmed')
    const session = ok(await auth('POST', 'verify', { type: 'sms', phone, token: await codeFor(phone) }))
    assert.equal(session.user.id, user.id)
    assert.equal(ok(await auth('POST', 'token?grant_type=password', { phone: `+${phone}`, password })).user.id, user.id)
    fails(await auth('POST', 'token?grant_type=password', { phone, password: 'wrong-one' }), 400, 'invalid_credentials')
    // Nobody learns that the number is taken
    const again = ok(await auth('POST', 'signup', { phone, password: 'another-Password-1' }))
    assert.notEqual(again.id, user.id)
    assert.deepEqual([again.phone, again.identities], [phone, []])
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(sent.length, 0)
  })
  test('without a code where the owner wants none', async () => {
    await settings({ SMS_AUTOCONFIRM: true })
    const phone = number()
    assert.ok(ok(await auth('POST', 'signup', { phone, password })).access_token)
    fails(await auth('POST', 'signup', { phone, password }), 422, 'user_already_exists')
    await settings({ SMS_AUTOCONFIRM: false })
  })
  for (const [name, by, code] of [['number', () => ({ phone: number() }), codeFor], ['address', () => ({ email: `early${++last}@example.com` }), async (to) => (await mail.to(to)).text.match(/code: (\d{6})/)[1]]]) {
    test(`somebody who signed up with a ${name} that is not theirs does not get in after its owner came`, async () => {
      const who = by()
      const [to] = Object.values(who)
      ok(await auth('POST', 'signup', { ...who, password }))
      await code(to)
      ok(await auth('POST', 'otp', who))
      const session = ok(await auth('POST', 'verify', { type: who.phone ? 'sms' : 'email', ...who, token: await code(to) }))
      assert.ok(session.access_token)
      fails(await auth('POST', 'token?grant_type=password', { ...who, password }), 400, 'invalid_credentials')
    })
  }
})

describe('a change', () => {
  test('of the number takes a code from the new one', async () => {
    const ann = await member()
    const bo = await member()
    const phone = number()
    fails(await auth('PUT', 'user', { phone: bo.phone }, bearer(ann)), 422, 'phone_exists')
    const user = ok(await auth('PUT', 'user', { phone }, bearer(ann)))
    assert.deepEqual([user.phone, user.new_phone], [ann.phone, phone])
    const token = await codeFor(phone)
    fails(await auth('POST', 'verify', { type: 'sms', phone, token }), 403, 'otp_expired')
    const session = ok(await auth('POST', 'verify', { type: 'phone_change', phone, token }))
    assert.deepEqual([session.user.id, session.user.phone, session.user.new_phone], [ann.user.id, phone, undefined])
    assert.equal(session.user.identities[0].identity_data.phone, phone)
    // The old number opens another account now
    assert.notEqual((await member(ann.phone)).user.id, ann.user.id)
  })
  test('a code for a number that was changed again is worth nothing', async () => {
    const ann = await member()
    const [first, second] = [number(), number()]
    ok(await auth('PUT', 'user', { phone: first }, bearer(ann)))
    const token = await codeFor(first)
    ok(await auth('PUT', 'user', { phone: second }, bearer(ann)))
    fails(await auth('POST', 'verify', { type: 'phone_change', phone: first, token }), 403, 'otp_expired')
    ok(await auth('POST', 'resend', { type: 'phone_change', phone: second }))
    await until(() => sent.length === 2)
    const newest = await codeFor(second)
    sent.length = 0
    assert.equal(ok(await auth('POST', 'verify', { type: 'phone_change', phone: second, token: newest })).user.phone, second)
  })
  test('of somebody with a mail address adds a second way in', async () => {
    const ann = await socket.user(`both${++last}@example.com`)
    const phone = number()
    ok(await socket.send('PUT', '/auth/v1/user', { headers: ann.headers, body: { phone } }))
    const session = ok(await auth('POST', 'verify', { type: 'phone_change', phone, token: await codeFor(phone) }))
    assert.deepEqual([session.user.id, session.user.app_metadata.providers.sort()], [ann.id, ['email', 'phone']])
    assert.equal((await member(phone)).user.id, ann.id)
  })
  test('of a password can ask for a code by phone', async () => {
    const ann = await member()
    ok(await auth('GET', 'reauthenticate', undefined, bearer(ann)))
    assert.match(await codeFor(ann.phone), /^\d{6}$/)
  })
  test('by the service key keeps the number and the identity together', async () => {
    const make = (body) => socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body })
    const [phone, other] = [number(), number()]
    const ann = ok(await make({ phone, phone_confirm: true, password }))
    fails(await make({ phone, password }), 422, 'phone_exists')
    const bo = ok(await make({ phone: other, phone_confirm: true }))
    const put = (body) => socket.send('PUT', `/auth/v1/admin/users/${ann.id}`, { headers: socket.service, body })
    fails(await put({ phone: bo.phone }), 422, 'phone_exists')
    const third = number()
    assert.equal(ok(await put({ phone: third })).identities[0].identity_data.phone, third)
    assert.equal(ok(await auth('POST', 'token?grant_type=password', { phone: third, password })).user.id, ann.id)
  })
})

describe('the services', () => {
  const each = {
    messagebird: [{ SMS_MESSAGEBIRD_ACCESS_KEY: 'key1', SMS_MESSAGEBIRD_ORIGINATOR: 'App' }, () => [201, { id: 'mb1' }], 'mb1', ({ url, form, authorization }) => assert.deepEqual([url, form.originator, authorization], ['/rest.messagebird.com/messages', 'App', 'AccessKey key1'])],
    textlocal: [{ SMS_TEXTLOCAL_API_KEY: 'key2', SMS_TEXTLOCAL_SENDER: 'App' }, () => [200, { status: 'success', messages: [{ id: 'tl1' }] }], 'tl1', ({ url, form }) => assert.deepEqual([url, form.sender, form.apikey], ['/api.textlocal.in/send/', 'App', 'key2'])],
    vonage: [{ SMS_VONAGE_API_KEY: 'key3', SMS_VONAGE_API_SECRET: 'word3', SMS_VONAGE_FROM: 'App' }, () => [200, { messages: [{ status: '0', 'message-id': 'vo1' }] }], 'vo1', ({ url, form }) => assert.deepEqual([url, form.from, form.api_key, form.api_secret, form.type], ['/rest.nexmo.com/sms/json', 'App', 'key3', 'word3', 'unicode'])],
  }
  for (const [provider, [keys, says, id, look]] of Object.entries(each)) {
    test(provider, async () => {
      await settings({ SMS_PROVIDER: provider, ...keys, SMS_TEMPLATE: 'Dein Schlüssel: {{ .Code }}' })
      answer = says
      const phone = number()
      assert.equal(ok(await auth('POST', 'otp', { phone })).message_id, id)
      look(sent[0])
      ok(await auth('POST', 'verify', { type: 'sms', phone, token: await codeFor(phone) }))
      fails(await auth('POST', 'otp', { phone, channel: 'whatsapp' }), 400, 'validation_failed')
      if (provider !== 'messagebird') {
        // They say 200 also when they refuse
        answer = () => [200, provider === 'vonage' ? { messages: [{ status: '4', 'error-text': 'Bad Credentials' }] } : { status: 'failure', errors: [{ message: 'Invalid login' }] }]
        fails(await auth('POST', 'otp', { phone }), 422, 'sms_send_failed')
        sent.length = 0
      }
      const shown = (await (await socket.signIn()).as('GET', '/api/platform/auth/default/config')).text
      assert.doesNotMatch(shown, /key[123]|word3/)
    })
  }
  test('Twilio through WhatsApp', async () => {
    await settings({ ...twilio, SMS_TWILIO_CONTENT_SID: 'HX1' })
    answer = () => [201, { sid: 'SM2', status: 'accepted' }]
    const phone = number()
    ok(await auth('POST', 'otp', { phone, channel: 'whatsapp' }))
    const [{ form }] = sent.splice(0)
    assert.deepEqual([form.To, form.From, form.ContentSid], [`whatsapp:+${phone}`, 'MG1', 'HX1'])
    ok(await auth('POST', 'verify', { type: 'sms', phone, token: JSON.parse(form.ContentVariables)[1] }))
    fails(await auth('POST', 'otp', { phone, channel: 'pigeon' }), 400, 'validation_failed')
  })
  test('Twilio Verify makes and checks its own codes', async () => {
    await settings({ SMS_PROVIDER: 'twilio_verify', SMS_TWILIO_VERIFY_ACCOUNT_SID: 'AC2', SMS_TWILIO_VERIFY_AUTH_TOKEN: 'word2', SMS_TWILIO_VERIFY_MESSAGE_SERVICE_SID: 'VA2' })
    answer = ({ url, form }) => (url.endsWith('/VerificationCheck') ? (form.Code === '424242' ? [200, { status: 'approved', to: form.To }] : [200, { status: 'pending', to: form.To }]) : [201, { sid: 'VE1', status: 'pending' }])
    const phone = number()
    ok(await auth('POST', 'otp', { phone }))
    const [{ url, form }] = sent
    assert.deepEqual([url, form], ['/verify.twilio.com/v2/Services/VA2/Verifications', { To: `+${phone}`, Channel: 'sms' }])
    fails(await auth('POST', 'verify', { type: 'sms', phone, token: '424241' }), 403, 'otp_expired')
    fails(await auth('POST', 'verify', { type: 'sms', phone, token: '' }), 403, 'otp_expired')
    ok(await auth('POST', 'verify', { type: 'sms', phone, token: '424242' }))
    // Without having asked for a code first, not even a right one works
    fails(await auth('POST', 'verify', { type: 'sms', phone, token: '424242' }), 403, 'otp_expired')
    sent.length = 0
    await settings({ ...twilio, SMS_TWILIO_CONTENT_SID: '' })
    answer = () => [200, { sid: 'SM1', status: 'queued' }]
  })
  test('numbers for trying things out have a code of their own, until their day', async () => {
    const [phone, other] = [number(), number()]
    await settings({ SMS_TEST_OTP: `${phone}=123456`, SMS_MAX_FREQUENCY: 60 })
    for (let i = 0; i < 2; i++) {
      ok(await auth('POST', 'otp', { phone }))
      ok(await auth('POST', 'verify', { type: 'sms', phone, token: '123456' }))
    }
    assert.equal(sent.length, 0)
    ok(await auth('POST', 'otp', { phone: other }))
    if ((await codeFor(other)) !== '123456') fails(await auth('POST', 'verify', { type: 'sms', phone: other, token: '123456' }), 403, 'otp_expired')
    await settings({ SMS_TEST_OTP_VALID_UNTIL: '2020-01-01T00:00:00Z' })
    ok(await auth('POST', 'otp', { phone }))
    assert.notEqual(await codeFor(phone), '123456')
    await settings({ SMS_TEST_OTP: '', SMS_MAX_FREQUENCY: 0 })
  })
})

describe('the second step by phone', () => {
  test('raises a session, once for each code', async () => {
    const ann = await socket.user(`steps${++last}@example.com`)
    const as = (method, path, body, headers = ann.headers) => socket.send(method, `/auth/v1/${path}`, { headers, body })
    fails(await as('POST', 'factors', { factor_type: 'phone', phone: number() }), 422, 'mfa_phone_enroll_not_enabled')
    await settings({ MFA_PHONE_ENROLL_ENABLED: true, MFA_PHONE_VERIFY_ENABLED: true, MFA_PHONE_MAX_FREQUENCY: 0, MFA_PHONE_TEMPLATE: 'Step two: {{ .Code }}', MFA_PHONE_OTP_LENGTH: 8 })
    const phone = number()
    assert.equal((await as('POST', 'factors', { factor_type: 'phone', phone: 'x' })).status, 400)
    const factor = ok(await as('POST', 'factors', { factor_type: 'phone', phone: `+${phone}`, friendly_name: 'mine' }))
    assert.deepEqual([factor.type, factor.phone, factor.totp], ['phone', phone, undefined])
    const challenge = ok(await as('POST', `factors/${factor.id}/challenge`, { channel: 'sms' }))
    assert.match(sent[0].form.Body, /^Step two: \d{8}$/)
    const code = await codeFor(phone)
    const kept = stored('mfa_challenges')
    assert.ok(kept.includes(challenge.id) && !guessable(kept, code, phone, challenge.id), kept)
    const verify = (more) => as('POST', `factors/${factor.id}/verify`, { challenge_id: challenge.id, code, ...more })
    fails(await verify({ code: '00000000' === code ? '1' : '00000000' }), 422, 'mfa_verification_failed')
    fails(await verify({ code: '' }), 422, 'mfa_verification_failed')
    // A code for the second step is none for the first
    fails(await auth('POST', 'verify', { type: 'sms', phone, token: code }), 403, 'otp_expired')
    const raised = ok(await verify())
    const claims = claimsOf(raised.access_token)
    assert.deepEqual([claims.aal, claims.amr[0].method], ['aal2', 'mfa/phone'])
    fails(await verify(), 422, 'mfa_challenge_expired')
    assert.deepEqual(raised.user.factors.map((f) => [f.factor_type, f.status, f.phone]), [['phone', 'verified', phone]])
    fails(await as('POST', 'factors', { factor_type: 'phone', phone: number() }, { ...socket.anon, ...bearer(raised) }), 422, 'mfa_verified_factor_exists')
    ok(await as('DELETE', `factors/${factor.id}`, undefined, { ...socket.anon, ...bearer(raised) }))
  })
})

describe('hooks', () => {
  const at = (name) => `http://127.0.0.1:${stand.address().port}/hook/${name}`
  const hook = (name, more = {}) => settings({ [`HOOK_${name}_ENABLED`]: true, [`HOOK_${name}_URI`]: at(name), [`HOOK_${name}_SECRETS`]: secret, ...more })
  const off = (name) => settings({ [`HOOK_${name}_ENABLED`]: false })
  const heard = (name) => until(() => hooks.findLast((one) => one.name === name))
  test('texts go to the app\'s own function, signed', async () => {
    await hook('SEND_SMS')
    const phone = number()
    ok(await auth('POST', 'otp', { phone }))
    const { event, body, headers } = await heard('SEND_SMS')
    assert.equal(sent.length, 0)
    assert.deepEqual([event.user.phone, event.sms.phone], [phone, phone])
    const signature = 'v1,' + createHmac('sha256', Buffer.from(secret.slice(9), 'base64')).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`).digest('base64')
    assert.equal(headers['webhook-signature'], signature)
    ok(await auth('POST', 'verify', { type: 'sms', phone, token: event.sms.otp }))
    hookSays = () => [200, { error: { http_code: 429, message: 'No more today' } }]
    const refused = await auth('POST', 'otp', { phone })
    fails(refused, 429, 'hook_error')
    assert.match(refused.text, /No more today/)
    hookSays = () => [500, {}]
    fails(await auth('POST', 'otp', { phone }), 500, 'hook_error')
    hookSays = () => [200, {}]
    await off('SEND_SMS')
  })
  test('mails go to the app\'s own function', async () => {
    await hook('SEND_EMAIL')
    const email = `hooked${++last}@example.com`
    ok(await auth('POST', 'otp?redirect_to=' + encodeURIComponent('https://app.example.com/in'), { email }))
    const { event } = await heard('SEND_EMAIL')
    assert.deepEqual([event.user.email, event.email_data.email_action_type, event.email_data.redirect_to], [email, 'signup', 'https://app.example.com/in'])
    const session = ok(await auth('POST', 'verify', { type: 'signup', token_hash: event.email_data.token_hash }))
    hooks.length = 0
    const next = `next${++last}@example.com`
    ok(await auth('PUT', 'user', { email: next }, bearer(session)))
    const change = (await heard('SEND_EMAIL')).event
    assert.deepEqual([hooks.length, change.user.new_email, change.email_data.email_action_type], [1, next, 'email_change'])
    ok(await auth('POST', 'verify', { type: 'email_change', email, token: change.email_data.token }))
    const done = ok(await auth('POST', 'verify', { type: 'email_change', token_hash: change.email_data.token_hash }))
    assert.equal(done.user.email, next)
    assert.equal(await mail.to(email, 300), null)
    await off('SEND_EMAIL')
  })
  test('the app decides about tries with a password', async () => {
    const ann = await socket.user(`tries${++last}@example.com`, password)
    const email = `tries${last}@example.com`
    const inside = () => socket.send('GET', '/auth/v1/user', { headers: ann.headers })
    ok(await inside())
    await hook('PASSWORD_VERIFICATION_ATTEMPT')
    hookSays = (name, { valid }) => [200, valid ? { decision: 'continue' } : { decision: 'reject', should_logout_user: true }]
    const right = ok(await auth('POST', 'token?grant_type=password', { email, password }))
    assert.deepEqual(hooks.at(-1).event, { user_id: right.user.id, valid: true })
    fails(await auth('POST', 'token?grant_type=password', { email, password: 'wrong' }), 400, 'invalid_credentials')
    await until(() => hooks.at(-1).event.valid === false)
    await new Promise((r) => setTimeout(r, 300))
    fails(await inside(), 403, 'session_not_found')
    hookSays = () => [200, { decision: 'reject', message: 'Locked for an hour' }]
    const locked = await auth('POST', 'token?grant_type=password', { email, password })
    fails(locked, 400, 'invalid_credentials')
    assert.match(locked.text, /Locked for an hour/)
    // What does not decide lets nobody in
    for (const says of [[200, {}], [200, { decision: 'maybe' }], [500, {}]]) {
      hookSays = () => says
      fails(await auth('POST', 'token?grant_type=password', { email, password }), 500, 'hook_error')
    }
    hookSays = () => [200, {}]
    await off('PASSWORD_VERIFICATION_ATTEMPT')
  })
  test('and about tries with a second step', async () => {
    const ann = await socket.user(`second${++last}@example.com`)
    const as = (method, path, body) => socket.send(method, `/auth/v1/${path}`, { headers: ann.headers, body })
    const phone = number()
    const factor = ok(await as('POST', 'factors', { factor_type: 'phone', phone }))
    const challenge = ok(await as('POST', `factors/${factor.id}/challenge`))
    const code = await codeFor(phone)
    await hook('MFA_VERIFICATION_ATTEMPT')
    hookSays = () => [200, { decision: 'reject' }]
    fails(await as('POST', `factors/${factor.id}/verify`, { challenge_id: challenge.id, code }), 403, 'mfa_verification_rejected')
    assert.deepEqual(hooks.at(-1).event, { factor_id: factor.id, factor_type: 'phone', user_id: ann.id, valid: true })
    fails(await as('GET', 'user'), 403, 'session_not_found')
    hookSays = () => [200, {}]
    await off('MFA_VERIFICATION_ATTEMPT')
  })
  test('the app hears of new users, before and after', async () => {
    await hook('BEFORE_USER_CREATED')
    await hook('AFTER_USER_CREATED')
    const phone = number()
    ok(await auth('POST', 'otp', { phone }))
    await codeFor(phone)
    const [first, second] = [await heard('BEFORE_USER_CREATED'), await heard('AFTER_USER_CREATED')]
    assert.deepEqual([first.event.user.phone, second.event.user.phone, first.event.metadata.name, second.event.metadata.name], [phone, phone, 'before-user-created', 'after-user-created'])
    assert.equal(first.event.user.id, second.event.user.id)
    hookSays = (name) => (name === 'BEFORE_USER_CREATED' ? [200, { error: { message: 'Not this number', http_code: 403 } }] : [200, {}])
    fails(await auth('POST', 'otp', { phone: number() }), 403, 'hook_error')
    // What fails afterwards takes nothing back
    hookSays = (name) => (name === 'AFTER_USER_CREATED' ? [500, {}] : [200, {}])
    const third = number()
    ok(await auth('POST', 'otp', { phone: third }))
    ok(await auth('POST', 'verify', { type: 'sms', phone: third, token: await codeFor(third) }))
    hookSays = () => [200, {}]
    await off('BEFORE_USER_CREATED')
    await off('AFTER_USER_CREATED')
  })
})

test('people hear of changes to their account, where the owner wants that', async () => {
  const names = ['PASSWORD_CHANGED', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_FACTOR_ENROLLED', 'MFA_FACTOR_UNENROLLED']
  const email = `told${++last}@example.com`
  const ann = await socket.user(email, password)
  const as = (method, path, body, headers = ann.headers) => socket.send(method, `/auth/v1/${path}`, { headers, body })
  ok(await as('PUT', 'user', { password: 'another-Password-2' }))
  assert.equal(await mail.to(email, 400), null, 'nothing before it is on')
  await settings(Object.fromEntries(names.map((name) => [`MAILER_NOTIFICATIONS_${name}_ENABLED`, true])))
  ok(await as('PUT', 'user', { password: 'another-Password-3' }))
  assert.match((await mail.to(email)).text, new RegExp(`password for your account ${email.replace('.', '\\.')} has just been changed`))
  const phone = number()
  ok(await as('PUT', 'user', { phone }))
  ok(await auth('POST', 'verify', { type: 'phone_change', phone, token: await codeFor(phone) }))
  assert.match((await mail.to(email)).text, new RegExp(phone))
  const own = number()
  const factor = ok(await as('POST', 'factors', { factor_type: 'phone', phone: own }))
  const challenge = ok(await as('POST', `factors/${factor.id}/challenge`))
  const raised = ok(await as('POST', `factors/${factor.id}/verify`, { challenge_id: challenge.id, code: await codeFor(own) }))
  assert.match((await mail.to(email)).text, /new factor \(phone\)/)
  ok(await as('DELETE', `factors/${factor.id}`, undefined, { ...socket.anon, ...bearer(raised) }))
  assert.match((await mail.to(email)).text, /factor \(phone\) has been unenrolled/)
  const next = `then${++last}@example.com`
  await settings({ MAILER_SECURE_EMAIL_CHANGE_ENABLED: false })
  ok(await as('PUT', 'user', { email: next }, { ...socket.anon, ...bearer(raised) }))
  const link = (await mail.to(next)).text.match(/verify\?token=([0-9a-f]+)/)[1]
  ok(await auth('POST', 'verify', { type: 'email_change', token_hash: link }))
  assert.match((await mail.to(email)).text, new RegExp(`from ${email} to ${next}`))
})
