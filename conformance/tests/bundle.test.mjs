import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { offers, requires } from '../src/capabilities.mjs'
import { anonClient, call } from '../src/clients.mjs'
import { difference, report } from '../src/difference.mjs'
import { serviceKey, url } from '../src/env.mjs'
import { condition, index, objects, type } from '../src/sql.mjs'

const admin = (path, options = {}) => call(`/socket/v1/admin${path}`, { key: serviceKey, ...options })
const apply = (sql) => admin('/schema/apply', { method: 'POST', body: { sql } })

// ---------------------------------------------------------------------------
// Nothing in this part needs an install
// ---------------------------------------------------------------------------

const about = {
  table: 'public.docs',
  known: new Map([
    ['public.docs', new Set(['id', 'org', 'team_id', 'user_id', 'status', 'title', 'meta', 'tags', 'expires_at'])],
    ['public.members', new Set(['team_id', 'user_id', 'role'])],
    ['public.teams', new Set(['id', 'owner_id'])],
  ]),
}
const same = (a, b) => {
  const [one, other] = [condition(a, about), condition(b, about)]
  expect(one).toBe(other)
  expect(one).not.toMatch(/^as written/)
}

describe('bundle: reading SQL', () => {
  // On the left what a person writes, on the right how Postgres prints it
  test.each([
    ['auth.uid() = user_id', '(auth.uid() = user_id)'],
    ['(select auth.uid()) = user_id', '(( SELECT auth.uid() AS uid) = user_id)'],
    ['docs.org = (select org from public.teams_of t)', '(org = ( SELECT org FROM teams_of t))'],
    ['team_id in (select team_id from members where user_id = auth.uid())', '(team_id IN ( SELECT members.team_id FROM members WHERE (members.user_id = auth.uid())))'],
    ['auth.uid() in (select m.user_id from public.members as m where m.team_id = docs.team_id)', '(auth.uid() IN ( SELECT m.user_id FROM members m WHERE (m.team_id = docs.team_id)))'],
    ['exists (select 1 from members m join teams t on t.id = m.team_id where m.user_id = auth.uid())', '(EXISTS ( SELECT 1 FROM (members m JOIN teams t ON ((t.id = m.team_id))) WHERE (m.user_id = auth.uid())))'],
    ["status in ('draft', 'sent')", "(status = ANY (ARRAY['draft'::text, 'sent'::text]))"],
    ["status not in ('draft', 'sent')", "(status <> ALL (ARRAY['draft'::text, 'sent'::text]))"],
    ["title like 'a%' and title not ilike '%b'", "((title ~~ 'a%'::text) AND (title !~~* '%b'::text))"],
    ["id between 1 and 5 or status is not null", '(((id >= 1) AND (id <= 5)) OR (status IS NOT NULL))'],
    ["(auth.jwt() -> 'app_metadata' ->> 'org') = org", "(((auth.jwt() -> 'app_metadata'::text) ->> 'org'::text) = org)"],
    ["expires_at > now() + interval '1 day'", "(expires_at > (now() + '1 day'::interval))"],
    ['not (user_id is distinct from auth.uid())', 'user_id IS NOT DISTINCT FROM auth.uid()'],
    ['(select count(*) from members where members.team_id = docs.team_id) > 1', '(( SELECT count(*) AS count FROM members WHERE (members.team_id = docs.team_id)) > 1)'],
    ["case when status = 'draft' then user_id = auth.uid() else true end", "CASE\n    WHEN (status = 'draft'::text) THEN (user_id = auth.uid())\n    ELSE true\nEND"],
    ['auth.uid() = any (select user_id from members)', '(auth.uid() IN ( SELECT members.user_id FROM members))'],
    ["position('a' in title) = 0", "(POSITION(('a'::text) IN (title)) = 0)"],
    ['extract(year from expires_at) > 2050', '(EXTRACT(year FROM expires_at) > (2050)::numeric)'],
    ['team_id in (select id from teams union select team_id from members)', '(team_id IN ( SELECT teams.id FROM teams UNION SELECT members.team_id FROM members))'],
  ])('%s is the same condition when Postgres prints it', (written, printed) => same(written, printed))

  test.each([
    ['auth.uid() = user_id', 'auth.uid() <> user_id'],
    ['a = 1 and b = 2', 'a = 1 or b = 2'],
    ['(a = 1 or b = 2) and c = 3', 'a = 1 or (b = 2 and c = 3)'],
    ['a - (b - c) = 0', '(a - b) - c = 0'],
    ["status = 'draft'", "status = 'Draft'"],
    ["status = 'a b'", "status = 'a  b'"],
    ['user_id = auth.uid()', '"User_id" = auth.uid()'],
    ['exists (select 1 from members where team_id = docs.team_id)', 'exists (select 1 from members where team_id = team_id)'],
    ['exists (select 1 from members where members.user_id = auth.uid())', 'exists (select 1 from members where docs.user_id = auth.uid())'],
    ['not a = 1', 'a = 1'],
    ['a is null', 'a is not null'],
    ['public.allowed(id)', 'private.allowed(id)'],
    ['id in (select id from teams limit 1)', 'id in (select id from teams limit 2)'],
    ['id::text = org', 'id::int = org'],
    ['a = 1', 'a = 1 -- or true\n or b = 2'],
  ])('%s is not %s', (one, other) => expect(condition(one, about)).not.toBe(condition(other, about)))

  test('a condition that cannot be read stays as it is written', () => {
    expect(condition('sum(a) over (partition by b) > 1')).toMatch(/^as written: /)
  })

  test('types and indexes have one way of writing', () => {
    expect(type('int4')).toBe(type('integer'))
    expect(type('varchar(20)')).toBe(type('character varying(20)'))
    expect(type('varchar(20)')).not.toBe(type('varchar(30)'))
    expect(index('create index a on public.docs (org)')).toBe(index('CREATE INDEX b ON public.docs USING btree (org)'))
    expect(index('create index a on docs (org desc)')).not.toBe(index('create index a on docs (org)'))
    expect(index('create unique index a on docs (org)')).not.toBe(index('create index a on docs (org)'))
  })

  test('who may run a function is read from the grants', () => {
    const open = 'create function public.one() returns int language sql as $$ select 1 $$;'
    const closed = `${open} revoke all on function public.one() from public; grant execute on function public.one() to authenticated;`
    expect(objects(open).rights.get('function public.one()')).toEqual({ anon: 'execute', authenticated: 'execute' })
    expect(objects(closed).rights.get('function public.one()')).toEqual({ anon: 'nothing', authenticated: 'execute' })
  })
})

const column = (name, more = {}) => ({ name, type: 'text', native_type: 'text', nullable: true, default: null, identity: null, generated: false, portable: true, ...more })
const folder = ({ tables, policies = [], files = {}, source = 'edition = "full"\nengine = "postgres"' }) => ({
  'socket.toml': `format = 1\n\n[source]\n${source}\n`,
  'schema/tables.json': JSON.stringify({ schemas: ['app'], enums: [], tables }),
  'policies/policies.json': JSON.stringify(policies),
  ...files,
})
const table = (name, columns, more = {}) => ({ schema: 'app', name, row_security: true, columns, primary_key: [], foreign_keys: [], unique: [], checks: [], indexes: [], ...more })

describe('bundle: telling two of them apart', () => {
  const before = folder({ tables: [table('notes', [column('title'), column('size', { type: 'bigint', native_type: 'bigint' }), column('old')]), table('gone', [column('a')])] })
  const after = folder({ tables: [table('notes', [column('title'), column('size', { type: 'integer', native_type: 'integer' }), column('fresh')]), table('made', [column('a')])] })

  test('a bundle does not differ from itself', () => {
    const found = difference(before, before)
    expect(found).toMatchObject({ same: true, added: [], changed: [], removed: [], would_drop: [] })
    expect(report(found)).toContain('Nothing differs.')
  })

  test('what is new, other and gone is named, and what would take data along', () => {
    const found = difference(after, before)
    expect(found.added.map((one) => `${one.kind} ${one.name}`)).toEqual(['table app.made', 'column app.notes.fresh'])
    expect(found.removed.map((one) => `${one.kind} ${one.name}`)).toEqual(['table app.gone', 'column app.notes.old'])
    expect(found.changed).toMatchObject([{ kind: 'column', name: 'app.notes.size', what: [{ what: 'type', install: 'bigint', folder: 'integer' }] }])
    expect(found.would_drop.map((one) => one.name).sort()).toEqual(['app.gone', 'app.notes.old', 'app.notes.size'])
    // The other way round the number fits, so nothing of it is lost
    expect(difference(before, after).would_drop.map((one) => one.name).sort()).toEqual(['app.made', 'app.notes.fresh'])
  })

  test('a rule that another database wrote in its own way is no difference', () => {
    const rule = (using) => [{ schema: 'app', table: 'notes', name: 'own', action: 'SELECT', roles: ['authenticated'], permissive: true, using, check: null }]
    const tables = [table('notes', [column('owner')])]
    expect(difference(folder({ tables, policies: rule('(owner = auth.uid())') }), folder({ tables, policies: rule('notes.owner = auth.uid()') })).same).toBe(true)
    expect(difference(folder({ tables, policies: rule('true') }), folder({ tables, policies: rule('owner = auth.uid()') })).changed).toHaveLength(1)
  })

  test('functions are compared file by file, and missing secrets are named', () => {
    const tables = []
    const server = (text, secrets) => ({ 'functions/functions.json': JSON.stringify([{ slug: 'hi', name: 'hi', entrypoint: 'index.ts', verify_jwt: true }]), 'functions/hi/index.ts': text, 'functions/secrets.json': JSON.stringify(secrets) })
    const found = difference(folder({ tables, files: server('a\nb\n', ['ONE', 'TWO']) }), folder({ tables, files: server('a\n', ['ONE']) }))
    expect(found.changed).toMatchObject([{ kind: 'function', name: 'hi', what: [{ what: 'file index.ts' }] }])
    expect(found.missing_secrets).toEqual(['TWO'])
  })

  test('sign-in settings are compared by name, and a text that is the usual one is no setting', () => {
    const config = (one) => ({ 'auth/config.json': JSON.stringify(one) })
    const tables = []
    const found = difference(folder({ tables, files: config({ DISABLE_SIGNUP: true, JWT_EXP: 3600, MAILER_SUBJECTS_INVITE: 'Come in', ONLY_THERE: 1 }) }), folder({ tables, files: config({ DISABLE_SIGNUP: false, JWT_EXP: 3600 }) }))
    expect(found.changed).toMatchObject([{ kind: 'sign-in setting', name: 'DISABLE_SIGNUP', what: [{ what: 'value', install: 'off', folder: 'on' }] }])
    expect(found.added).toMatchObject([{ kind: 'sign-in setting', name: 'MAILER_SUBJECTS_INVITE' }])
  })
})

// ---------------------------------------------------------------------------
// Against the install
// ---------------------------------------------------------------------------

const SLUG = 'conf-bundled'
const CODE = `import { word } from './lib/word.ts'
Deno.serve(() => Response.json({ word, secret: Deno.env.get('CONF_BUNDLE_SECRET') ?? null }))
`
const SECRET = 'conformance-bundle-secret-value'
const putFunction = (files, more = {}) => admin(`/functions/${SLUG}`, { method: 'PUT', body: { name: 'Bundled', verify_jwt: false, entrypoint: 'index.ts', files, ...more } })
const removeFunction = () => admin(`/functions/${SLUG}`, { method: 'DELETE' })

/** The command itself, as a person runs it */
const run = (...flags) =>
  new Promise((done) => {
    execFile(process.execPath, [fileURLToPath(new URL('../bundle.mjs', import.meta.url)), ...flags], { env: { ...process.env, SOCKET_URL: url, SOCKET_SERVICE_KEY: serviceKey } }, (error, out, said) =>
      done({ code: error?.code ?? 0, out, said })
    )
  })

/** Only the function of these checks: a project can have others */
const only = (bundle, change = (one) => one) => ({
  format: 1,
  files: {
    'socket.toml': bundle.files['socket.toml'],
    'schema/tables.json': JSON.stringify({ schemas: [], enums: [], tables: [] }),
    'functions/functions.json': JSON.stringify(JSON.parse(bundle.files['functions/functions.json']).filter((one) => one.slug === SLUG).map(change)),
    'functions/secrets.json': bundle.files['functions/secrets.json'],
    ...Object.fromEntries(Object.entries(bundle.files).filter(([path]) => path.startsWith(`functions/${SLUG}/`))),
  },
})

describe('bundle: server functions', () => {
  let bundle
  const post = (query, body) => admin(`/import${query}`, { method: 'POST', body })

  beforeAll(async () => {
    if (!(await offers('admin.bundle_functions'))) return
    await putFunction({ 'index.ts': CODE, 'lib/word.ts': "export const word = 'hélló'\n", '.env': `CONF_BUNDLE_SECRET=${SECRET}\n` })
    await admin('/functions/secrets', { method: 'POST', body: { secrets: [{ name: 'CONF_BUNDLE_SECRET', value: SECRET }] } })
    bundle = (await admin('/export')).json
  })
  afterAll(async () => {
    if (!(await offers('admin.bundle_functions'))) return
    await removeFunction()
    await admin('/functions/secrets', { method: 'DELETE', body: { names: ['CONF_BUNDLE_SECRET'] } })
  })

  test('their code travels as files, one folder for each', async (context) => {
    await requires(context, 'admin.bundle_functions')
    expect(JSON.parse(bundle.files['functions/functions.json']).find((one) => one.slug === SLUG)).toMatchObject({ slug: SLUG, name: 'Bundled', entrypoint: 'index.ts', verify_jwt: false })
    expect(bundle.files[`functions/${SLUG}/index.ts`]).toBe(CODE)
    expect(bundle.files[`functions/${SLUG}/lib/word.ts`]).toBe("export const word = 'hélló'\n")
  })

  test('a secret is named, and its value never travels', async (context) => {
    await requires(context, 'admin.bundle_functions')
    expect(JSON.parse(bundle.files['functions/secrets.json'])).toContain('CONF_BUNDLE_SECRET')
    expect(JSON.stringify(bundle)).not.toContain(SECRET)
    expect(Object.keys(bundle.files).filter((path) => path.includes('.env'))).toEqual([])
  })

  test('an export of some schemas leaves the functions out', async (context) => {
    await requires(context, 'admin.bundle_functions')
    const { json } = await admin('/export?schemas=public')
    expect(Object.keys(json.files).filter((path) => path.startsWith(`functions/${SLUG}/`))).toEqual([])
  })

  test('a dry run says what it would write, and writes nothing', async (context) => {
    await requires(context, 'admin.bundle_functions')
    await removeFunction()
    const { status, json } = await post('?dry_run=true', only(bundle))
    expect((await post('', { ...only(bundle), dry_run: true })).json.dry_run).toBe(true)
    expect(status).toBe(200)
    expect(json.functions).toMatchObject({ written: [SLUG], unchanged: [], skipped: [] })
    expect((await admin(`/functions/${SLUG}`)).status).toBe(404)
  })

  test('an import brings them back, and they answer', async (context) => {
    await requires(context, 'admin.bundle_functions', 'functions.typescript')
    const { json } = await post('', only(bundle))
    expect(json.functions.written).toEqual([SLUG])
    const { json: back } = await admin(`/functions/${SLUG}`)
    expect(back).toMatchObject({ name: 'Bundled', verify_jwt: false, entrypoint: 'index.ts' })
    expect(back.files).toEqual({ 'index.ts': CODE, 'lib/word.ts': "export const word = 'hélló'\n" })
    let answer
    for (let attempt = 0; attempt < 40; attempt++) {
      answer = await call(`/functions/v1/${SLUG}`, { key: null })
      if (answer.status === 200) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    expect(answer.json).toEqual({ word: 'hélló', secret: SECRET })
  })

  test('one that is there is kept when it is the same, and not overwritten when it is another', async (context) => {
    await requires(context, 'admin.bundle_functions')
    await putFunction({ 'index.ts': CODE, 'lib/word.ts': "export const word = 'hélló'\n" })
    expect((await post('', only(bundle))).json.functions).toMatchObject({ written: [], unchanged: [SLUG] })
    await putFunction({ 'index.ts': '// mine\n' })
    const refused = await post('', only(bundle))
    expect(refused.status).toBe(422)
    expect(refused.json.message).toContain(SLUG)
    expect((await admin(`/functions/${SLUG}`)).json.files).toEqual({ 'index.ts': '// mine\n' })
    expect((await post('?mode=replace', only(bundle))).json.functions.written).toEqual([SLUG])
    expect((await admin(`/functions/${SLUG}`)).json.files['index.ts']).toBe(CODE)
  })

  test('secrets that the install lacks are named', async (context) => {
    await requires(context, 'admin.bundle_functions')
    const body = only(bundle)
    body.files['functions/secrets.json'] = JSON.stringify(['CONF_BUNDLE_SECRET', 'CONF_NOT_HERE'])
    expect((await post('?dry_run=true&mode=replace', body)).json.functions.missing_secrets).toEqual(['CONF_NOT_HERE'])
  })

  test('a bundle from before functions travelled still goes in', async (context) => {
    await requires(context, 'admin.bundle_functions')
    for (const list of [undefined, '[]\n']) {
      const files = { 'socket.toml': bundle.files['socket.toml'], 'schema/tables.json': JSON.stringify({ schemas: [], enums: [], tables: [] }) }
      if (list) files['functions/functions.json'] = list
      const { status, json } = await post('?dry_run=true&mode=replace', { format: 1, files })
      expect(status).toBe(200)
      expect(json.functions.written).toEqual([])
    }
  })

  test('a function cannot be written outside its folder', async (context) => {
    await requires(context, 'admin.bundle_functions')
    for (const slug of ['../auth', 'a/b', '.hidden', '']) {
      const { status } = await post('?dry_run=true', { format: 1, files: { ...only(bundle).files, 'functions/functions.json': JSON.stringify([{ slug, files: { 'index.ts': 'x' } }]) } })
      expect(status, slug).toBe(400)
    }
    const { status } = await post('?dry_run=true', only(bundle, (one) => ({ ...one, files: { '../../escape.ts': 'x' } })))
    expect(status).toBe(400)
  })
})

describe('bundle: sign-in settings', () => {
  const settings = (wanted) => ({ format: 1, files: { 'socket.toml': 'format = 1\n\n[source]\nengine = "postgres"\n', 'auth/config.json': JSON.stringify(wanted) } })
  // Dry runs only, so that the install keeps its own
  const look = (wanted, mode = 'create') => admin(`/import?dry_run=true&mode=${mode}`, { method: 'POST', body: settings(wanted) })

  test('they travel by name, without a secret', async (context) => {
    await requires(context, 'admin.bundle_auth')
    const { files } = (await admin('/export')).json
    const config = JSON.parse(files['auth/config.json'])
    expect(Object.keys(config)).toEqual(expect.arrayContaining(['DISABLE_SIGNUP', 'JWT_EXP', 'PASSWORD_MIN_LENGTH']))
    expect(Object.keys(config).filter((name) => /SECRET|_PASS$|TOKEN$|_KEY$|^SMTP_(HOST|USER)|TEST_OTP/.test(name))).toEqual([])
    expect((await admin('/export?schemas=public')).json.files['auth/config.json']).toBeUndefined()
    // The same again changes nothing
    expect((await look(config, 'replace')).json.auth).toEqual({ changed: [], kept: [], left_out: [], missing_secrets: [], waiting: [] })
  })

  test('an import refuses a secret, and names what is set on each install', async (context) => {
    await requires(context, 'admin.bundle_auth')
    for (const name of ['SMTP_PASS', 'EXTERNAL_GOOGLE_SECRET']) {
      const refused = await look({ [name]: 'conformance-secret' })
      expect(refused.status).toBe(400)
      expect(refused.text).toContain(name)
      expect(refused.text).not.toContain('conformance-secret')
    }
    const { auth } = (await look({ SMTP_HOST: 'mail.conformance.invalid', HOOK_SEND_SMS_URI: 'https://conformance.invalid', CONF_NO_SUCH: 1, JWT_EXP: 'soon' }, 'replace')).json
    expect([auth.changed, auth.waiting]).toEqual([[], []])
    expect(auth.left_out.map((one) => one.name).sort()).toEqual(['CONF_NO_SUCH', 'HOOK_SEND_SMS_URI', 'JWT_EXP', 'SMTP_HOST'])
  })

  test('the key of the project alone changes none of them, and a wrong token stops the import', async (context) => {
    await requires(context, 'admin.bundle_auth')
    const now = JSON.parse((await admin('/export')).json.files['auth/config.json'])
    const wanted = { PASSWORD_MIN_LENGTH: now.PASSWORD_MIN_LENGTH + 1 }
    const body = { ...settings(wanted) }
    expect((await admin('/import?mode=replace', { method: 'POST', body })).json.auth).toMatchObject({ changed: [], waiting: ['PASSWORD_MIN_LENGTH'] })
    expect(JSON.parse((await admin('/export')).json.files['auth/config.json'])).toEqual(now)
    const wrong = await admin('/import?mode=replace', { method: 'POST', body, headers: { 'x-socket-access-token': `sbp_${'0'.repeat(40)}` } })
    expect(wrong.status, wrong.text).toBe(401)
    expect(JSON.parse((await admin('/export')).json.files['auth/config.json'])).toEqual(now)
  })

  test('a sign-in service waits for its secret, and a hook for its function', async (context) => {
    await requires(context, 'admin.bundle_auth')
    const service = { EXTERNAL_KEYCLOAK_ENABLED: true, EXTERNAL_KEYCLOAK_CLIENT_ID: 'conf', EXTERNAL_KEYCLOAK_URL: 'https://conformance.invalid' }
    const { auth } = (await look(service)).json
    // An install that has the service already keeps its own
    if (auth.kept.length === 0) {
      expect(auth.waiting).toEqual(['EXTERNAL_KEYCLOAK_CLIENT_ID', 'EXTERNAL_KEYCLOAK_URL'])
      expect(auth.missing_secrets).toEqual(['EXTERNAL_KEYCLOAK_SECRET'])
    }
    const hook = (await look({ HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true, HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/conf_nowhere/claims' })).json.auth
    expect([hook.changed, hook.waiting]).toEqual([[], []])
    expect(hook.left_out.length + hook.kept.length).toBeGreaterThan(0)
  })
})

describe('bundle: what an import leaves as it is', () => {
  const clean = () => apply('drop schema if exists conf_folder cascade; drop schema if exists conf_beside cascade;')
  beforeAll(async () => {
    if (await offers('admin.import')) await clean()
  })
  afterAll(async () => {
    if (await offers('admin.import')) await clean()
  })

  test('rows travel whole, whatever their columns are called', async (context) => {
    await requires(context, 'admin.import', 'admin.export', 'admin.rows')
    await clean()
    const made = await apply(`create schema conf_folder; create table conf_folder.a (id int primary key, t text, "row" text, "value" text, "Key" text, "select" text); insert into conf_folder.a values (1, 'a', 'b', 'c', 'd', 'e');`)
    expect(made.status, made.text).toBe(200)
    const whole = { id: 1, t: 'a', row: 'b', value: 'c', Key: 'd', select: 'e' }
    expect((await admin('/rows?table=conf_folder.a')).json.rows).toEqual([whole])
    const bundle = (await admin('/export?schemas=conf_folder&seed=true')).json
    expect(JSON.parse(bundle.files['seed/conf_folder.a.ndjson'])).toEqual(whole)
    const back = await admin('/import?mode=replace', { method: 'POST', body: bundle })
    expect(back.status, back.text).toBe(200)
    expect((await admin('/rows?table=conf_folder.a')).json.rows).toEqual([whole])
  })

  test('a schema is not replaced while columns elsewhere use its types', async (context) => {
    await requires(context, 'admin.import', 'admin.export')
    await clean()
    const made = await apply("create schema conf_folder; create type conf_folder.mood as enum ('calm'); create table conf_folder.a (id int primary key); create schema conf_beside; create table conf_beside.keep (id int primary key, m conf_folder.mood); insert into conf_beside.keep values (1, 'calm');")
    expect(made.status, made.text).toBe(200)
    const bundle = (await admin('/export?schemas=conf_folder')).json
    const refused = await admin('/import?mode=replace', { method: 'POST', body: bundle })
    expect(refused.status).toBe(422)
    expect(refused.json.message).toContain('conf_beside.keep')
    expect((await admin('/rows?table=conf_beside.keep')).json.rows).toEqual([{ id: 1, m: 'calm' }])
    await apply('drop schema conf_beside cascade')
    expect((await admin('/import?mode=replace', { method: 'POST', body: bundle })).status).toBe(200)
  })

  test('replacing a schema keeps an extension that lives in it, and the columns that use it', async (context) => {
    await requires(context, 'admin.import', 'admin.export', 'database.extensions')
    await clean()
    const made = await apply('create schema conf_folder; create extension hstore with schema conf_folder; create table conf_folder.a (id int primary key, more conf_folder.hstore); create table conf_folder.b (id int generated always as identity primary key, n serial); create view conf_folder.v as select id from conf_folder.b; create sequence conf_folder.s; create schema conf_beside; create table conf_beside.keep (id int primary key, more conf_folder.hstore); insert into conf_beside.keep values (1, $$a=>1$$);')
    if (made.status !== 200) return context.skip(`not offered: this host has no such extension to make (${made.json?.message})`)
    const bundle = (await admin('/export?schemas=conf_folder')).json
    const again = await admin('/import?mode=replace', { method: 'POST', body: bundle })
    expect(again.status, again.text).toBe(200)
    expect((await admin('/rows?table=conf_beside.keep')).json.rows[0]).toMatchObject({ id: 1 })
    expect(Object.keys((await admin('/rows?table=conf_beside.keep')).json.rows[0])).toContain('more')
    await apply('drop extension hstore cascade')
  })

  test('a rule that is nothing but a query travels with its brackets', async (context) => {
    await requires(context, 'admin.import', 'admin.export', 'database.sql_policies')
    await clean()
    await apply('create schema conf_folder; create table conf_folder.a (id int primary key); alter table conf_folder.a enable row level security; create policy p on conf_folder.a for select to anon using ((select auth.uid() is null)); create policy q on conf_folder.a for insert to anon with check (case when id = 1 then true else false end);')
    const bundle = (await admin('/export?schemas=conf_folder')).json
    const back = await admin('/import?mode=replace', { method: 'POST', body: bundle })
    expect(back.status, back.text).toBe(200)
    const after = (await admin('/export?schemas=conf_folder')).json
    expect(after.files['policies/policies.json']).toBe(bundle.files['policies/policies.json'])
    expect(JSON.parse(after.files['policies/policies.json']).map((one) => one.roles)).toEqual([['anon'], ['anon']])
  })
})

describe('bundle: the command', () => {
  let place
  beforeAll(async () => {
    place = await mkdtemp(join(tmpdir(), 'socket-bundle-'))
    if (await offers('admin.import')) await apply('drop schema if exists conf_folder cascade; create schema conf_folder; create table conf_folder.a (id int primary key, title text); insert into conf_folder.a values (1, $$one$$);')
  })
  afterAll(async () => {
    await rm(place, { recursive: true, force: true })
    if (await offers('admin.import')) await apply('drop schema if exists conf_folder cascade;')
  })

  test('a folder that was just pulled does not differ', async (context) => {
    await requires(context, 'admin.export', 'admin.rows')
    expect((await run('pull', place)).code).toBe(0)
    expect(await readdir(place)).toContain('socket.toml')
    const { code, out } = await run('diff', place, '--exit-code')
    expect(out).toContain('Nothing differs.')
    expect(code).toBe(0)
  })

  test('diff names what changed and which rows would go, and writes nothing', async (context) => {
    await requires(context, 'admin.export', 'admin.rows')
    const file = join(place, 'schema/tables.json')
    const schema = JSON.parse(await readFile(file, 'utf8'))
    const one = schema.tables.find((item) => item.schema === 'conf_folder')
    one.columns = one.columns.filter((item) => item.name !== 'title').concat(column('extra'))
    await writeFile(file, JSON.stringify(schema))
    const before = (await admin('/export?seed=true')).json
    const { code, out } = await run('diff', place, '--json', '--exit-code')
    expect(code).toBe(2)
    const found = JSON.parse(out)
    expect(found).toMatchObject({
      same: false,
      added: [{ kind: 'column', name: 'conf_folder.a.extra' }],
      removed: [{ kind: 'column', name: 'conf_folder.a.title' }],
      would_drop: [{ kind: 'column', name: 'conf_folder.a.title', has_rows: true }],
    })
    expect(found.push.loses_rows_of).toContain('conf_folder.a')
    const text = (await run('diff', place)).out
    expect(text).toContain('conf_folder.a.title')
    const after = (await admin('/export?seed=true')).json
    for (const path of Object.keys(before.files)) if (path !== 'socket.toml') expect(after.files[path], path).toBe(before.files[path])
  })
})
