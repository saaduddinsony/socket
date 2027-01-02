import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { capabilities, requires } from '../src/capabilities.mjs'
import { anonClient, call, deleteUser, serviceClient, uniqueEmail } from '../src/clients.mjs'
import { anonKey, serviceKey } from '../src/env.mjs'

const admin = (path, options = {}) => call(`/socket/v1/admin${path}`, { key: serviceKey, ...options })
const service = serviceClient()
const STATUSES = ['native', 'emulated', 'stored', 'unavailable']

/** Skips the running test on an install from before the capabilities document. */
async function requiresDocument(context) {
  if (!(await capabilities()).documented) context.skip('not offered: capabilities')
}

describe('socket: capabilities', () => {
  test('the document names the contract, the edition and the version', async (context) => {
    await requiresDocument(context)
    const { status, json } = await call('/socket/v1/capabilities')
    expect(status).toBe(200)
    expect(json.contract).toBe('1')
    expect(['full', 'local', 'php', 'wordpress']).toContain(json.edition)
    expect(typeof json.version).toBe('string')
    expect(typeof json.project.ref).toBe('string')
    expect(typeof json.engine.database).toBe('string')
    expect(json.bundle.reads).toContain(json.bundle.writes)
  })

  test('every feature has one of the four statuses', async (context) => {
    await requiresDocument(context)
    const { json } = await call('/socket/v1/capabilities')
    const features = Object.entries(json.features)
    expect(features.length).toBeGreaterThan(10)
    for (const [id, feature] of features) {
      expect(STATUSES, id).toContain(feature.status)
      if (feature.status === 'unavailable') expect(typeof feature.note, id).toBe('string')
    }
  })

  test('the document lists the features every edition must report', async (context) => {
    await requiresDocument(context)
    const { json } = await call('/socket/v1/capabilities')
    for (const id of [
      'rest', 'rest.rpc', 'auth.password', 'auth.signup', 'auth.anonymous', 'storage',
      'storage.signed_urls', 'realtime.broadcast', 'realtime.postgres_changes',
      'database.sql_functions', 'database.triggers', 'functions.typescript',
      'admin.schema_apply', 'admin.export', 'admin.import', 'admin.rows', 'admin.users',
      'backups', 'backups.restore', 'backups.offsite', 'backups.point_in_time',
    ]) {
      expect(json.features[id], id).toBeDefined()
    }
  })

  test('the document agrees with the Auth settings', async (context) => {
    await requiresDocument(context)
    const { json } = await call('/socket/v1/capabilities')
    const settings = (await call('/auth/v1/settings')).json
    expect(json.features['auth.signup'].status === 'unavailable').toBe(settings.disable_signup)
  })

  test('it is refused without a key and readable with the service key', async (context) => {
    await requiresDocument(context)
    expect((await call('/socket/v1/capabilities', { key: null })).status).toBe(401)
    expect((await call('/socket/v1/capabilities', { key: 'made-up-key' })).status).toBe(401)
    expect((await call('/socket/v1/capabilities', { key: serviceKey })).status).toBe(200)
  })
})

describe('socket: admin API access', () => {
  test.each([
    ['GET', '/settings'],
    ['GET', '/export'],
    ['GET', '/rows?table=conf_books'],
    ['GET', '/users'],
    ['POST', '/schema/apply'],
    ['POST', '/import'],
  ])('%s %s needs the service key', async (method, path, context) => {
    await requires(context, 'admin.settings')
    const body = method === 'POST' ? {} : undefined
    expect((await call(`/socket/v1/admin${path}`, { key: null, method, body })).status).toBe(401)
    expect((await call(`/socket/v1/admin${path}`, { key: anonKey, method, body })).status).toBe(403)
  })

  test('settings describe the project and hold no key', async (context) => {
    await requires(context, 'admin.settings')
    const { status, json, text } = await admin('/settings')
    expect(status).toBe(200)
    expect(typeof json.project.ref).toBe('string')
    expect(Array.isArray(json.api.schemas)).toBe(true)
    expect(typeof json.database.engine).toBe('string')
    expect(text).not.toContain(serviceKey)
    expect(text).not.toContain(anonKey)
  })
})

describe('socket: applying a schema', () => {
  afterAll(async () => {
    await admin('/schema/apply', {
      method: 'POST',
      body: { sql: 'drop table if exists public.conf_applied, public.conf_half;' },
    })
  })

  test('a dry run checks the SQL and changes nothing', async (context) => {
    await requires(context, 'admin.schema_apply')
    const { status, json } = await admin('/schema/apply', {
      method: 'POST',
      body: { sql: 'create table public.conf_applied (id int primary key);', dry_run: true },
    })
    expect(status).toBe(200)
    expect(json).toEqual({ applied: false, dry_run: true })
    const rows = await admin('/rows?table=conf_applied')
    expect(rows.status).toBe(400)
  })

  test('a dry run reports SQL that would fail', async (context) => {
    await requires(context, 'admin.schema_apply')
    const { status, json } = await admin('/schema/apply', {
      method: 'POST',
      body: { sql: 'alter table public.conf_no_such_table add column x int;', dry_run: true },
    })
    expect(status).toBe(422)
    expect(json.message).toContain('conf_no_such_table')
  })

  test('applied SQL is there, and the Data API sees it', async (context) => {
    await requires(context, 'admin.schema_apply')
    const { status, json } = await admin('/schema/apply', {
      method: 'POST',
      body: {
        sql: `create table public.conf_applied (id int primary key, label text);
              insert into public.conf_applied values (1, 'applied');
              grant select on public.conf_applied to service_role;`,
      },
    })
    expect(status).toBe(200)
    expect(json).toEqual({ applied: true, dry_run: false })

    let seen
    for (let attempt = 0; attempt < 20 && !seen?.data; attempt++) {
      seen = await service.from('conf_applied').select('*')
      if (!seen.data) await new Promise((resolve) => setTimeout(resolve, 500))
    }
    expect(seen.data).toEqual([{ id: 1, label: 'applied' }])
  })

  test('a script that fails half way leaves nothing behind', async (context) => {
    await requires(context, 'admin.schema_apply')
    const { status } = await admin('/schema/apply', {
      method: 'POST',
      body: {
        sql: `create table public.conf_half (id int primary key);
              insert into public.conf_no_such_table values (1);`,
      },
    })
    expect(status).toBe(422)
    expect((await admin('/rows?table=conf_half')).status).toBe(400)
  })

  test('a request with no SQL is refused', async (context) => {
    await requires(context, 'admin.schema_apply')
    expect((await admin('/schema/apply', { method: 'POST', body: {} })).status).toBe(400)
  })
})

describe('socket: exporting a project', () => {
  let bundle
  beforeAll(async () => {
    if (!(await capabilities()).features['admin.export']) return
    bundle = (await admin('/export?seed=true')).json
  })

  test('the bundle has its manifest and its parts', async (context) => {
    await requires(context, 'admin.export')
    expect(bundle.format).toBe(1)
    expect(Object.keys(bundle.files)).toEqual(
      expect.arrayContaining([
        'socket.toml', 'schema/tables.json', 'policies/policies.json', 'storage/buckets.json',
        'auth/settings.json', 'realtime/tables.json', 'functions/functions.json',
      ])
    )
    expect(bundle.files['socket.toml']).toMatch(/^format = 1$/m)
    expect(bundle.files['socket.toml']).toMatch(/^\[source\]$/m)
  })

  test('tables are described without a database dialect', async (context) => {
    await requires(context, 'admin.export')
    const { schemas, tables } = JSON.parse(bundle.files['schema/tables.json'])
    expect(schemas).toContain('public')
    const books = tables.find((table) => table.schema === 'public' && table.name === 'conf_books')
    expect(books.primary_key).toEqual(['id'])
    expect(books.row_security).toBe(true)
    const types = Object.fromEntries(books.columns.map((column) => [column.name, column.type]))
    expect(types).toMatchObject({
      id: 'bigint', title: 'text', pages: 'integer', published: 'date', in_print: 'boolean', meta: 'json',
    })
    expect(books.columns.find((column) => column.name === 'title').nullable).toBe(false)
    expect(books.foreign_keys).toHaveLength(1)
    expect(books.foreign_keys[0]).toMatchObject({
      columns: ['author_id'],
      references: { schema: 'public', table: 'conf_authors', columns: ['id'] },
      on_delete: 'cascade',
    })
  })

  test('a simple policy is also written as a rule', async (context) => {
    await requires(context, 'admin.export')
    const policies = JSON.parse(bundle.files['policies/policies.json'])
    const owner = policies.find((policy) => policy.name === 'conf_notes_owner')
    expect(owner).toMatchObject({
      schema: 'public', table: 'conf_notes', action: 'all', roles: ['authenticated'],
      rule: { who: ['authenticated'], action: 'all', rows: { own: 'owner' } },
      postgres_only: false,
    })
    const read = policies.find((policy) => policy.name === 'conf_books_read')
    expect(read.rule).toEqual({ who: ['public'], action: 'select', rows: 'all' })
  })

  test('a policy that needs SQL is marked as such and keeps its SQL', async (context) => {
    await requires(context, 'admin.export', 'database.sql_policies')
    const policies = JSON.parse(bundle.files['policies/policies.json'])
    const files = policies.find((policy) => policy.name === 'conf_files_owner')
    expect(files).toMatchObject({ schema: 'storage', table: 'objects', rule: null, postgres_only: true })
    expect(files.using).toContain('conf-private')
  })

  test('buckets and realtime tables are listed', async (context) => {
    await requires(context, 'admin.export')
    const buckets = JSON.parse(bundle.files['storage/buckets.json'])
    expect(buckets.find((bucket) => bucket.id === 'conf-public')).toMatchObject({ public: true })
    expect(buckets.find((bucket) => bucket.id === 'conf-private')).toMatchObject({ public: false })
    if ((await capabilities()).features['realtime.postgres_changes'] === 'native') {
      expect(JSON.parse(bundle.files['realtime/tables.json'])).toContainEqual({
        schema: 'public', table: 'conf_events',
      })
    }
  })

  test('with seed, the rows travel one JSON object a line', async (context) => {
    await requires(context, 'admin.export')
    const lines = bundle.files['seed/public.conf_books.ndjson'].trim().split('\n')
    expect(lines).toHaveLength(6)
    expect(JSON.parse(lines[2])).toMatchObject({ id: 3, title: 'Solaris', tags: ['classic', 'ocean'] })
  })

  test('without seed, no rows travel', async (context) => {
    await requires(context, 'admin.export')
    const { json } = await admin('/export')
    expect(Object.keys(json.files).filter((path) => path.startsWith('seed/'))).toEqual([])
  })

  test('the bundle holds no key and no password hash', async (context) => {
    await requires(context, 'admin.export')
    const everything = JSON.stringify(bundle)
    expect(everything).not.toContain(serviceKey)
    expect(everything).not.toContain(anonKey)
    expect(everything).not.toMatch(/\$2[aby]\$\d\d\$/)
  })
})

describe('socket: importing a project', () => {
  // A bundle written by hand, as one from another edition would be: tables and rules, no SQL dump
  const handwritten = {
    format: 1,
    files: {
      'socket.toml': 'format = 1\n\n[project]\nname = "conformance"\n\n[source]\nedition = "php"\nengine = "mysql"\n',
      'schema/tables.json': JSON.stringify({
        schemas: ['conf_bundle'],
        enums: [],
        tables: [
          {
            schema: 'conf_bundle', name: 'teams', row_security: true,
            columns: [
              { name: 'id', type: 'bigint', native_type: 'bigint(20)', nullable: false, default: null, identity: 'by default', generated: false, portable: true },
              { name: 'name', type: 'text', native_type: 'varchar(191)', nullable: false, default: null, identity: null, generated: false, portable: true },
            ],
            primary_key: ['id'], foreign_keys: [], checks: [], indexes: [],
            unique: [{ name: 'teams_name_key', columns: ['name'] }],
          },
          {
            schema: 'conf_bundle', name: 'members', row_security: true,
            columns: [
              { name: 'id', type: 'bigint', native_type: 'bigint(20)', nullable: false, default: null, identity: 'by default', generated: false, portable: true },
              { name: 'team_id', type: 'bigint', native_type: 'bigint(20)', nullable: false, default: null, identity: null, generated: false, portable: true },
              { name: 'user_id', type: 'uuid', native_type: 'char(36)', nullable: true, default: null, identity: null, generated: false, portable: true },
              { name: 'joined', type: 'datetime', native_type: 'datetime', nullable: true, default: null, identity: null, generated: false, portable: true },
              { name: 'profile', type: 'json', native_type: 'json', nullable: true, default: null, identity: null, generated: false, portable: true },
            ],
            primary_key: ['id'], unique: [], checks: [], indexes: [],
            foreign_keys: [
              { name: 'members_team_fk', columns: ['team_id'], references: { schema: 'conf_bundle', table: 'teams', columns: ['id'] }, on_delete: 'cascade', on_update: 'no action' },
            ],
          },
        ],
      }),
      'policies/policies.json': JSON.stringify([
        { schema: 'conf_bundle', table: 'teams', name: 'teams_read', action: 'select', roles: [], permissive: true, using: null, check: null, postgres_only: false, rule: { who: ['public'], action: 'select', rows: 'all' } },
        { schema: 'conf_bundle', table: 'members', name: 'members_own', action: 'all', roles: ['authenticated'], permissive: true, using: null, check: null, postgres_only: false, rule: { who: ['authenticated'], action: 'all', rows: { own: 'user_id' } } },
      ]),
      // Children before parents, on purpose: an import must not depend on the order of files
      'seed/conf_bundle.members.ndjson':
        '{"id":1,"team_id":10,"user_id":null,"joined":"2026-01-02T03:04:05+00:00","profile":{"role":"lead"}}\n{"id":2,"team_id":11,"user_id":null,"joined":null,"profile":null}\n',
      'seed/conf_bundle.teams.ndjson': '{"id":10,"name":"red"}\n{"id":11,"name":"blue"}\n',
    },
  }
  const post = (query, body) => admin(`/import${query}`, { method: 'POST', body })
  const drop = () =>
    admin('/schema/apply', { method: 'POST', body: { sql: 'drop schema if exists conf_bundle cascade;' } })

  beforeAll(async () => {
    if ((await capabilities()).features['admin.import']) await drop()
  })
  afterAll(async () => {
    if ((await capabilities()).features['admin.import']) await drop()
  })

  test('a dry run checks the bundle and changes nothing', async (context) => {
    await requires(context, 'admin.import')
    const { status, json } = await post('?dry_run=true', handwritten)
    expect(status).toBe(200)
    expect(json).toMatchObject({ imported: false, dry_run: true, mode: 'create' })
    expect((await admin('/rows?table=conf_bundle.teams')).status).toBe(400)
  })

  test('a bundle from another edition arrives with its tables, keys and rows', async (context) => {
    await requires(context, 'admin.import')
    const { status, json } = await post('', handwritten)
    expect(status).toBe(200)
    expect(json).toMatchObject({ imported: true, summary: { tables: 2, policies: 2 } })
    const teams = await admin('/rows?table=conf_bundle.teams')
    expect(teams.json.rows).toEqual([{ id: 10, name: 'red' }, { id: 11, name: 'blue' }])
    const members = await admin('/rows?table=conf_bundle.members')
    expect(members.json.rows[0]).toMatchObject({ id: 1, team_id: 10, profile: { role: 'lead' } })
    expect(new Date(members.json.rows[0].joined).toISOString()).toBe('2026-01-02T03:04:05.000Z')
  })

  test('its rules became real policies', async (context) => {
    await requires(context, 'admin.import', 'admin.export')
    const { json } = await admin('/export?schemas=conf_bundle')
    const policies = JSON.parse(json.files['policies/policies.json'])
    expect(policies.map((policy) => policy.name).sort()).toEqual(['members_own', 'teams_read'])
    expect(policies.find((policy) => policy.name === 'members_own')).toMatchObject({
      action: 'all', roles: ['authenticated'], rule: { rows: { own: 'user_id' } },
    })
    const { tables } = JSON.parse(json.files['schema/tables.json'])
    expect(tables.every((table) => table.row_security)).toBe(true)
  })

  test('ids continue after the rows that arrived', async (context) => {
    await requires(context, 'admin.import', 'admin.rows')
    const written = await admin('/rows', {
      method: 'POST',
      body: { table: 'conf_bundle.teams', rows: [{ name: 'green' }] },
    })
    expect(written.json).toMatchObject({ inserted: 1 })
    const teams = await admin('/rows?table=conf_bundle.teams')
    expect(teams.json.rows.find((team) => team.name === 'green').id).toBeGreaterThan(11)
  })

  test('importing over what is there is refused, and nothing changes', async (context) => {
    await requires(context, 'admin.import')
    const { status } = await post('', handwritten)
    expect(status).toBe(422)
    expect((await admin('/rows?table=conf_bundle.teams')).json.rows).toHaveLength(3)
  })

  test('an export goes back in unchanged', async (context) => {
    await requires(context, 'admin.import', 'admin.export')
    const before = (await admin('/export?schemas=conf_bundle&seed=true')).json
    const { status, json } = await post('?mode=replace', before)
    expect(status).toBe(200)
    expect(json.mode).toBe('replace')
    const after = (await admin('/export?schemas=conf_bundle&seed=true')).json
    for (const path of Object.keys(before.files)) {
      if (path === 'socket.toml') continue
      expect(after.files[path], path).toBe(before.files[path])
    }
  })

  test('a bundle cannot touch a schema that belongs to Socket', async (context) => {
    await requires(context, 'admin.import')
    const hostile = {
      format: 1,
      files: {
        'socket.toml': handwritten.files['socket.toml'],
        'schema/tables.json': JSON.stringify({ schemas: ['auth'], enums: [], tables: [] }),
      },
    }
    const { status, json } = await post('?mode=replace&dry_run=true', hostile)
    expect(status).toBe(400)
    expect(json.message).toContain('auth')
  })

  test('a bundle in a newer format is refused with a reason', async (context) => {
    await requires(context, 'admin.import')
    const { status, json } = await post('?dry_run=true', {
      format: 99,
      files: { 'socket.toml': 'format = 99\n' },
    })
    expect(status).toBe(400)
    expect(json.message).toContain('99')
  })

  test('something that is not a bundle is refused', async (context) => {
    await requires(context, 'admin.import')
    expect((await post('', { hello: 'world' })).status).toBe(400)
    expect((await post('?mode=overwrite', handwritten)).status).toBe(400)
  })
})

describe('socket: copying rows', () => {
  test('a table is read a page at a time, in key order', async (context) => {
    await requires(context, 'admin.rows')
    const first = (await admin('/rows?table=conf_books&limit=4')).json
    expect(first).toMatchObject({ table: 'public.conf_books', primary_key: ['id'] })
    expect(first.rows.map((row) => row.id)).toEqual([1, 2, 3, 4])
    expect(typeof first.next).toBe('string')
    const second = (await admin(`/rows?table=conf_books&limit=4&after=${first.next}`)).json
    expect(second.rows.map((row) => row.id)).toEqual([5, 6])
    expect(second.next).toBeNull()
  })

  test('rows are read past row security', async (context) => {
    await requires(context, 'admin.rows')
    const { json } = await admin('/rows?table=public.conf_private')
    expect(json.rows).toHaveLength(1)
  })

  test('rows that are already there are refused or skipped, as asked', async (context) => {
    await requires(context, 'admin.rows')
    const rows = [{ id: 1, name: 'Ursula K. Le Guin' }, { id: 500, name: 'Conf Rows Author' }]
    const refused = await admin('/rows', { method: 'POST', body: { table: 'conf_authors', rows } })
    expect(refused.status).toBe(422)
    const skipped = await admin('/rows', {
      method: 'POST',
      body: { table: 'conf_authors', rows, on_conflict: 'skip' },
    })
    expect(skipped.json).toMatchObject({ inserted: 1, skipped: 1 })
    await service.from('conf_authors').delete().eq('id', 500)
  })

  test('tables that belong to Socket are not served', async (context) => {
    await requires(context, 'admin.rows')
    expect((await admin('/rows?table=auth.users')).status).toBe(400)
    expect((await admin('/rows?table=conf_no_such_table')).status).toBe(400)
    expect((await admin('/rows?table=conf_books&after=nonsense')).status).toBe(400)
  })
})

describe('socket: copying users', () => {
  let userId
  afterAll(async () => {
    await deleteUser(userId)
  })

  test('a user leaves with their password hash and comes back able to sign in', async (context) => {
    await requires(context, 'admin.users', 'auth.admin', 'auth.password')
    const email = uniqueEmail('travel')
    const password = 'the same password as before'
    const created = await service.auth.admin.createUser({
      email, password, email_confirm: true, user_metadata: { seat: '14C' },
    })
    userId = created.data.user.id

    let exported
    let after = ''
    do {
      const page = (await admin(`/users?limit=200${after ? `&after=${after}` : ''}`)).json
      exported = page.users.find((user) => user.id === userId)
      after = page.next
    } while (!exported && after)
    expect(exported.email).toBe(email)
    expect(exported.encrypted_password).toMatch(/^\$2[aby]\$/)
    expect(exported.identities[0]).toMatchObject({ provider: 'email' })

    await service.auth.admin.deleteUser(userId)
    const imported = await admin('/users', { method: 'POST', body: { users: [exported] } })
    expect(imported.json).toMatchObject({ imported: 1, skipped: 0 })

    const signIn = await anonClient().auth.signInWithPassword({ email, password })
    expect(signIn.error).toBeNull()
    expect(signIn.data.user.id).toBe(userId)
    expect(signIn.data.user.user_metadata).toMatchObject({ seat: '14C' })

    const again = await admin('/users', { method: 'POST', body: { users: [exported] } })
    expect(again.json).toMatchObject({ imported: 0, skipped: 1 })
  })
})
