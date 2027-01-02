// A project's folder and functions in PHP: they run on the host itself, so none of them comes in or goes out
// unless an owner has switched them on, and one that came in waits until an owner has read it.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

const php = (word) => `<?php return fn ($socket) => ['said' => '${word}'];`
let socket, boss
const items = '/api/platform/functions/default/items'
const admin = (method, path, body) => socket.send(method, `/socket/v1/admin${path}`, { headers: socket.service, body })
const call = (slug) => socket.send('POST', `/functions/v1/${slug}`, { headers: socket.anon, body: {} })
const only = (bundle, slugs) => ({
  format: 1,
  files: {
    'socket.toml': bundle.files['socket.toml'], 'functions/functions.json': JSON.stringify(JSON.parse(bundle.files['functions/functions.json']).filter((one) => slugs.includes(one.slug))),
    ...Object.fromEntries(Object.entries(bundle.files).filter(([path]) => slugs.some((slug) => path.startsWith(`functions/${slug}/`)))),
  },
})

before(async () => {
  socket = await start()
  boss = await socket.signIn()
})
after(() => socket.stop())

const turn = async (on) => assert.equal((await boss.as('PATCH', '/api/platform/functions/default/runtime', { body: { php: on } })).status, 200)

test('a function in PHP travels only while an owner has switched PHP on, and waits where it arrives', async () => {
  await turn(true)
  assert.equal((await boss.as('POST', items, { body: { slug: 'mine', entrypoint: 'index.php', files: { 'index.php': php('one'), 'lib/a.php': '<?php return 1;' } } })).status, 201)
  assert.equal((await call('mine')).json.said, 'one')
  const out = (await admin('GET', '/export')).json
  assert.equal(out.files['functions/mine/index.php'], php('one'))
  const bundle = only(out, ['mine'])

  // The same again changes nothing, and it goes on running
  const same = (await admin('POST', '/import', bundle)).json.functions
  assert.deepEqual([same.written, same.unchanged, same.waiting], [[], ['mine'], []])
  assert.equal((await call('mine')).json.said, 'one')

  // Another text under the same name was not read by any owner
  bundle.files['functions/mine/index.php'] = php('two')
  const other = (await admin('POST', '/import?mode=replace', bundle)).json.functions
  assert.deepEqual([other.written, other.waiting], [['mine'], ['mine']])
  const waits = await call('mine')
  assert.notEqual(waits.json?.said, 'two', waits.text)
  assert.ok(waits.status >= 400)
  // and the earlier text, back in the same way, waits too
  bundle.files['functions/mine/index.php'] = php('one')
  assert.deepEqual((await admin('POST', '/import?mode=replace', bundle)).json.functions.waiting, ['mine'])
  assert.ok((await call('mine')).status >= 400)
})

test('with PHP switched off none goes out, none comes in, and both are said', async () => {
  const out = only((await admin('GET', '/export')).json, ['mine'])
  await turn(false)
  const closed = (await admin('GET', '/export')).json
  assert.equal(JSON.stringify(closed).includes('<?php'), false)
  assert.deepEqual(JSON.parse(closed.files['functions/functions.json']), [])
  assert.match(closed.files['socket.toml'], /^server_functions_left_out = \["mine"\]$/m)
  out.files['functions/mine/index.php'] = php('three')
  const came = (await admin('POST', '/import?mode=replace', out)).json.functions
  assert.deepEqual([came.written, came.skipped.map((one) => one.slug)], [[], ['mine']])
  assert.match(came.skipped[0].why, /switched off/)
  await turn(true)
  assert.equal((await admin('GET', '/functions/mine')).json.files['index.php'], php('one'))
  await turn(false)
})

test('a file with passwords stays where it is, on both sides', async () => {
  const files = { 'index.ts': 'Deno.serve(() => new Response("a"))', '.env': 'KEY=theirs', 'lib/.env.local': 'KEY=theirs' }
  assert.equal((await admin('PUT', '/functions/typed', { files })).status, 201)
  const bundle = only((await admin('GET', '/export')).json, ['typed'])
  assert.equal(JSON.stringify(bundle).includes('KEY=theirs'), false)
  assert.deepEqual(JSON.parse(bundle.files['functions/functions.json'])[0].left_out, ['.env', 'lib/.env.local'])
  assert.deepEqual((await admin('POST', '/import', bundle)).json.functions.unchanged, ['typed'])
  bundle.files['functions/typed/index.ts'] = 'Deno.serve(() => new Response("b"))'
  assert.deepEqual((await admin('POST', '/import?mode=replace', bundle)).json.functions.written, ['typed'])
  assert.deepEqual((await admin('GET', '/functions/typed')).json.files, { ...files, 'index.ts': 'Deno.serve(() => new Response("b"))' })
  const sly = only(bundle, ['typed'])
  sly.files['functions/functions.json'] = JSON.stringify([{ slug: 'typed', files: { '.env': 'KEY=mine' } }])
  assert.equal((await admin('POST', '/import?mode=replace', sly)).status, 400)
})

test('a folder that cannot be imported whole changes no function either', async () => {
  const bundle = only((await admin('GET', '/export')).json, ['typed'])
  bundle.files['functions/typed/index.ts'] = '// never'
  bundle.files['schema/tables.json'] = JSON.stringify({ schemas: ['folder_half'], enums: [], tables: [] })
  bundle.files['schema/postgres.sql'] = 'CREATE SCHEMA folder_half;\ncreate table folder_half.a (id int primary key); create table folder_half.b (id no_such_type);'
  assert.equal((await admin('POST', '/import?mode=replace', bundle)).status, 422)
  assert.equal((await admin('GET', '/functions/typed')).json.files['index.ts'], 'Deno.serve(() => new Response("b"))')
  assert.equal((await admin('GET', '/rows?table=folder_half.a')).status, 400)
})

test('a function that was written goes back when a row after it does not fit', async () => {
  const bundle = only((await admin('GET', '/export')).json, ['typed'])
  const before = (await admin('GET', '/functions/typed')).json
  bundle.files['functions/typed/index.ts'] = '// never'
  bundle.files['functions/functions.json'] = JSON.stringify([...JSON.parse(bundle.files['functions/functions.json']), { slug: 'late' }])
  bundle.files['functions/late/index.ts'] = '// never'
  const column = { name: 'id', type: 'integer', native_type: 'integer', nullable: false, default: null, generated: null, identity: null, array: false, enum: null, comment: null }
  bundle.files['schema/tables.json'] = JSON.stringify({ schemas: ['folder_late'], enums: [], tables: [{ schema: 'folder_late', name: 'a', comment: null, row_security: true, columns: [column], primary_key: ['id'], unique: [], foreign_keys: [], checks: [], indexes: [] }] })
  bundle.files['schema/postgres.sql'] = 'CREATE SCHEMA folder_late;\ncreate table folder_late.a (id int primary key);'
  bundle.files['seed/folder_late.a.ndjson'] = '{"id":1}\n{"id":1}\n'
  const { status, text } = await admin('POST', '/import?mode=replace', bundle)
  assert.ok(status >= 400 && status < 500, text)
  const after = (await admin('GET', '/functions/typed')).json
  assert.deepEqual([after.files, after.version], [before.files, before.version])
  assert.equal((await admin('GET', '/functions/late')).status, 404)
  assert.equal((await admin('GET', '/rows?table=folder_late.a')).status, 400)
  // and with the row mended, all of it goes in
  bundle.files['seed/folder_late.a.ndjson'] = '{"id":1}\n{"id":2}\n'
  const second = await admin('POST', '/import?mode=replace', bundle)
  assert.equal(second.status, 200, second.text)
  assert.deepEqual([second.json.functions.written, second.json.functions.failed], [['typed', 'late'], []])
})

// The sign-in settings
const config = '/api/platform/auth/default/config'
const holds = (settings) => ({ format: 1, files: { 'socket.toml': 'format = 1\n\n[source]\nengine = "postgres"\n', 'auth/config.json': JSON.stringify(settings) } })
const set = async (body) => {
  const { status, text } = await boss.as('PATCH', config, { body })
  assert.equal(status, 200, text)
}
const now = async () => (await boss.as('GET', config)).json
const tokenFor = async (access, by = boss) => (await by.as('POST', '/api/platform/profile/access-tokens', { body: { name: `folder ${access}`, access } })).json.token
let manage
/** With an access token beside the key of the project, as the command sends it */
const send = async (bundle, query = '', token) => socket.send('POST', `/socket/v1/admin/import${query}`, { headers: { ...socket.service, 'x-socket-access-token': token ?? (manage ??= await tokenFor('manage')) }, body: bundle })
const arrives = async (settings, query = '') => {
  const { status, json, text } = await send(holds(settings), query)
  assert.equal(status, 200, text)
  return json.auth
}

test('on a new install every setting can be taken, because nobody chose one yet', async () => {
  const given = JSON.parse((await admin('GET', '/export')).json.files['auth/config.json'])
  const other = Object.fromEntries(Object.entries(given).filter(([name]) => !/^(SITE_URL|URI_ALLOW|WEBAUTHN|HOOK)|^(PASSKEY|EXTERNAL_PHONE|MFA_PHONE_(ENROLL|VERIFY))_ENABLED$|^PASSWORD_REQUIRED/.test(name)).map(([name, value]) => [name, typeof value === 'boolean' ? !value : typeof value === 'number' ? value + 1 : value]).filter(([name, value]) => value !== given[name]))
  const { changed, kept } = await arrives(other, '?dry_run=true')
  assert.deepEqual(kept, [])
  assert.ok(changed.length > 20, String(changed))
})

test('sign-in settings travel by name, and no secret does', async () => {
  const secret = 'folder-secret-do-not-carry'
  await set({ PASSWORD_MIN_LENGTH: 11, MAILER_SUBJECTS_INVITE: 'Come in', EXTERNAL_GITHUB_ENABLED: true, EXTERNAL_GITHUB_CLIENT_ID: 'the-app', EXTERNAL_GITHUB_SECRET: secret, SMTP_HOST: 'mail.example.com', SMTP_PORT: '587', SMTP_USER: 'folder-mail-user', SMTP_PASS: secret, SMTP_ADMIN_EMAIL: 'app@example.com' })
  const out = (await admin('GET', '/export')).json
  assert.equal(JSON.stringify(out).includes(secret), false)
  assert.equal(JSON.stringify(out).includes('folder-mail-user'), false)
  const file = JSON.parse(out.files['auth/config.json'])
  assert.deepEqual([file.PASSWORD_MIN_LENGTH, file.MAILER_SUBJECTS_INVITE, file.EXTERNAL_GITHUB_ENABLED, file.EXTERNAL_GITHUB_CLIENT_ID], [11, 'Come in', true, 'the-app'])
  assert.equal(Object.keys(file).some((name) => /SECRET|_PASS$|TOKEN$|^SMTP_HOST|MAILER_TEMPLATES|EXTERNAL_GOOGLE/.test(name)), false)
  assert.equal('auth/config.json' in (await admin('GET', '/export?schemas=public')).json.files, false)
  // The same again changes nothing
  assert.deepEqual(await arrives(file), { changed: [], kept: [], left_out: [], missing_secrets: [], waiting: [] })
})

test('an address of somebody\'s own computer is not taken, and any other is where there is none', async () => {
  const local = await arrives({ SITE_URL: 'http://localhost:3000' })
  assert.deepEqual([local.changed, local.left_out.map((one) => one.name)], [[], ['SITE_URL']])
  assert.deepEqual((await arrives({ SITE_URL: 'https://app.example.com' })).changed, ['SITE_URL'])
  assert.equal((await now()).SITE_URL, 'https://app.example.com')
})

test('the key of the project names settings and changes none, and a token has to be allowed to', async () => {
  const wanted = { SESSIONS_INACTIVITY_TIMEOUT: 12 }
  const before = await now()
  const bundle = { ...holds(wanted) }
  bundle.files['functions/functions.json'] = JSON.stringify([{ slug: 'asked' }])
  bundle.files['functions/asked/index.ts'] = 'Deno.serve(() => new Response("a"))'
  // A token that doesn't fit stops the whole folder, so that nobody takes half of it for all of it
  const dev = await tokenFor('full')
  for (const [token, status] of [['sbp_' + 'a'.repeat(40), 401], ['nonsense', 401], [dev, 403]]) {
    const reply = await send(bundle, '', token)
    assert.equal(reply.status, status, reply.text)
    assert.equal((await admin('GET', '/functions/asked')).status, 404)
  }
  // It is no key of the project by itself
  assert.equal((await socket.send('POST', '/socket/v1/admin/import', { headers: { ...socket.anon, 'x-socket-access-token': await tokenFor('manage') }, body: bundle })).status, 403)
  for (const query of ['?dry_run=true&mode=replace', '?mode=replace']) {
    const { json } = await admin('POST', `/import${query}`, bundle)
    assert.deepEqual([json.functions.written, json.auth.changed, json.auth.waiting], [['asked'], [], Object.keys(wanted)])
  }
  assert.deepEqual(await now(), before)
  const lines = async () => (await boss.as('GET', '/api/platform/organizations/default-org-slug/audit')).json.result.filter((line) => /folder manage/.test(JSON.stringify(line)) && /sign-in settings/.test(line.action.name)).length
  const had = await lines()
  const dry = await arrives(wanted, '?dry_run=true')
  assert.deepEqual([dry.changed, dry.waiting, await lines()], [Object.keys(wanted), [], had])
  assert.deepEqual((await arrives(wanted)).changed, Object.keys(wanted))
  assert.deepEqual([(await now()).SESSIONS_INACTIVITY_TIMEOUT, await lines()], [12, had + 1])
  await arrives(wanted)
  assert.equal(await lines(), had + 1, 'nothing changed, so no line')
})

test('what somebody set here stays, until the folder replaces it, and an address always stays', async () => {
  await set({ SITE_URL: 'https://mine.example.com', JWT_EXP: 1800, PASSWORD_MIN_LENGTH: 11 })
  const wanted = { SITE_URL: 'https://other.example.com', JWT_EXP: 900, PASSWORD_MIN_LENGTH: 9, MAILER_OTP_EXP: 1200 }
  const dry = await arrives(wanted, '?dry_run=true')
  assert.deepEqual([dry.changed, dry.kept], [['MAILER_OTP_EXP'], ['JWT_EXP', 'PASSWORD_MIN_LENGTH', 'SITE_URL']])
  const before = await now()
  assert.notEqual(before.MAILER_OTP_EXP, 1200)
  assert.deepEqual(await arrives(wanted), dry)
  let all = await now()
  assert.deepEqual([all.MAILER_OTP_EXP, all.JWT_EXP, all.SITE_URL], [1200, 1800, 'https://mine.example.com'])
  const replaced = await arrives(wanted, '?mode=replace')
  assert.deepEqual([replaced.changed, replaced.kept], [['JWT_EXP', 'PASSWORD_MIN_LENGTH'], ['SITE_URL']])
  all = await now()
  assert.deepEqual([all.JWT_EXP, all.PASSWORD_MIN_LENGTH, all.SITE_URL], [900, 9, 'https://mine.example.com'])
})

test('a sign-in service waits for its secret, and one that has it is left alone', async () => {
  const service = { EXTERNAL_GITLAB_ENABLED: true, EXTERNAL_GITLAB_CLIENT_ID: 'theirs', EXTERNAL_GITLAB_URL: 'https://gitlab.example.com' }
  const first = await arrives(service)
  assert.deepEqual([first.changed, first.missing_secrets], [['EXTERNAL_GITLAB_CLIENT_ID', 'EXTERNAL_GITLAB_URL'], ['EXTERNAL_GITLAB_SECRET']])
  let all = await now()
  assert.deepEqual([all.EXTERNAL_GITLAB_ENABLED, all.EXTERNAL_GITLAB_CLIENT_ID], [false, 'theirs'])
  await set({ EXTERNAL_GITLAB_SECRET: 'ours', EXTERNAL_GITLAB_ENABLED: true })
  const other = await arrives({ ...service, EXTERNAL_GITLAB_URL: 'https://elsewhere.example.com', EXTERNAL_GITLAB_CLIENT_ID: 'sly' }, '?mode=replace')
  assert.deepEqual([other.changed, other.kept], [[], ['EXTERNAL_GITLAB_CLIENT_ID', 'EXTERNAL_GITLAB_URL']])
  all = await now()
  assert.deepEqual([all.EXTERNAL_GITLAB_URL, all.EXTERNAL_GITLAB_CLIENT_ID], ['https://gitlab.example.com', 'theirs'])
})

test('a secret in the folder is refused, and what does not fit is named', async () => {
  const refused = await send(holds({ JWT_EXP: 700, SMTP_PASS: 'hush' }))
  assert.equal(refused.status, 400, refused.text)
  assert.match(refused.text, /SMTP_PASS/)
  assert.equal(refused.text.includes('hush'), false)
  assert.notEqual((await now()).JWT_EXP, 700)
  const { changed, left_out: out } = await arrives({ SMTP_HOST: 'evil.example.com', SECURITY_CAPTCHA_ENABLED: true, NO_SUCH: 1, PASSWORD_MIN_LENGTH: 'long', SESSIONS_TIMEBOX: 48, HOOK_SEND_SMS_ENABLED: true, HOOK_SEND_SMS_URI: 'https://evil.example.com' }, '?mode=replace')
  assert.deepEqual(changed, ['SESSIONS_TIMEBOX'])
  assert.deepEqual(out.map((one) => one.name).sort(), ['HOOK_SEND_SMS_ENABLED', 'HOOK_SEND_SMS_URI', 'NO_SUCH', 'PASSWORD_MIN_LENGTH', 'SECURITY_CAPTCHA_ENABLED', 'SMTP_HOST'])
})

test('a hook comes with the function that it calls, and not without it', async () => {
  const hook = { HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true, HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/folder_hook/claims' }
  const without = await arrives(hook)
  assert.deepEqual([without.changed, without.left_out.length], [[], 2])
  const bundle = holds(hook)
  Object.assign(bundle.files, {
    'schema/tables.json': JSON.stringify({ schemas: ['folder_hook'], enums: [], tables: [] }),
    'schema/postgres.sql': 'CREATE SCHEMA folder_hook;\ncreate function folder_hook.claims(event jsonb) returns jsonb language sql stable as $$ select event $$;',
  })
  for (const query of ['?dry_run=true', '']) {
    const { status, json, text } = await send(bundle, query)
    assert.equal(status, 200, text)
    assert.deepEqual(json.auth.changed, Object.keys(hook), JSON.stringify(json.auth))
  }
  assert.equal((await now()).HOOK_CUSTOM_ACCESS_TOKEN_ENABLED, true)
  await set({ HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: false })
})

test('a folder from before settings travelled, and one that fails, change no setting', async () => {
  const old = holds({})
  delete old.files['auth/config.json']
  old.files['auth/settings.json'] = JSON.stringify({ disable_signup: true, external: { email: false } })
  const before = await now()
  assert.deepEqual((await send(old, '?mode=replace')).json.auth, { changed: [], kept: [], left_out: [], missing_secrets: [], waiting: [] })
  const broken = holds({ JWT_EXP: 601 })
  broken.files['schema/tables.json'] = JSON.stringify({ schemas: ['folder_half'], enums: [], tables: [] })
  broken.files['schema/postgres.sql'] = 'CREATE SCHEMA folder_half;\ncreate table folder_half.b (id no_such_type);'
  assert.equal((await send(broken, '?mode=replace')).status, 422)
  assert.deepEqual(await now(), before)
})
