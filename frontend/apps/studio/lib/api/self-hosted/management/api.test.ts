import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cliProfile, handleManagementRequest, managementRoutes } from './api'
import { cliRefOf } from './cli-ref'
import { currentStack } from '../project-stack'

const mocks = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
  executeQuery: vi.fn(),
  executeReadOnlySql: vi.fn(),
  getSocketProjects: vi.fn(),
  createLoginRole: vi.fn(),
  generateTypescriptTypes: vi.fn(),
  applyAndTrackMigrations: vi.fn(),
  getMigration: vi.fn(),
  fetchGet: vi.fn(),
}))

vi.mock('../read-only-access', () => ({
  assertReadOnlyAccess: vi.fn(async () => {}),
  ReadOnlyAccessError: class extends Error {},
}))
vi.mock('../access-tokens', async (original) => ({
  ...(await original<typeof import('../access-tokens')>()),
  verifyAccessToken: mocks.verifyAccessToken,
}))
vi.mock('../query', () => ({ executeQuery: mocks.executeQuery }))
vi.mock('../project-role', () => ({ executeProjectSql: mocks.executeQuery }))
vi.mock('../read-only-sql', () => ({ executeReadOnlySql: mocks.executeReadOnlySql }))
vi.mock('../generate-types', () => ({ generateTypescriptTypes: mocks.generateTypescriptTypes }))
vi.mock('../migrations', () => ({
  applyAndTrackMigrations: mocks.applyAndTrackMigrations,
  listMigrationVersions: vi.fn().mockResolvedValue({ data: [], error: undefined }),
  getMigration: mocks.getMigration,
}))
vi.mock('@/data/fetchers', () => ({ fetchGet: mocks.fetchGet }))
vi.mock('../util', () => ({ pgMetaHeaders: () => ({}) }))
vi.mock('./login-role', () => ({ createLoginRole: mocks.createLoginRole }))
vi.mock('../metadata', () => ({
  getSocketProjects: mocks.getSocketProjects,
  getSocketOrganizations: vi.fn().mockResolvedValue([{ id: 1, slug: 'acme', name: 'Acme' }]),
  getSocketUserProfile: vi.fn(),
  createSocketProject: vi.fn(),
  updateSocketProject: vi.fn(),
  deleteSocketProject: vi.fn(),
  refreshSocketProjectStatus: vi.fn().mockResolvedValue(null),
  getProjectStack: vi.fn(async (ref: string) => ({
    ref,
    kind: ref === 'default' ? 'default' : 'stack',
    apiUrl: `https://kong-of-${ref}`,
    anonKey: `anon-of-${ref}`,
    serviceKey: `service-of-${ref}`,
  })),
}))

const SHOP = 'ripfktagiynlyjvlcmlq'
const project = (ref: string, extra = {}) => ({
  id: ref === 'default' ? 1 : 2,
  ref,
  name: ref,
  organization_id: 1,
  status: 'ACTIVE_HEALTHY',
  region: 'local',
  inserted_at: '2026-01-01T00:00:00Z',
  ...(ref === SHOP
    ? {
        stack_kind: 'stack',
        db_password: 'p',
        jwt_secret: 's',
        anon_key: 'a',
        service_role_key: 'k',
      }
    : {}),
  ...extra,
})

const READ = ['projects_read', 'database_read']
const WRITE = [...READ, 'database_write']
const grant = (permissions: string[], projectRefs: string[] | null = null) => ({
  id: 9,
  name: 't',
  projectRefs,
  permissions,
})

async function call(
  method: string,
  path: string,
  body?: unknown,
  query: Record<string, string> = {}
) {
  const { req, res } = createMocks({
    method: method as 'GET',
    headers: { authorization: `Bearer sbp_${'a'.repeat(40)}` },
    body: body as Record<string, unknown>,
    query,
  })
  await handleManagementRequest(req, res, path.split('/').filter(Boolean))
  const text = res._getData()
  return { status: res._getStatusCode(), body: text ? JSON.parse(text) : undefined, res }
}

describe('the management API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    mocks.getSocketProjects.mockResolvedValue([
      project('default'),
      project(SHOP),
      // The old kind, a schema in the default database: not offered here
      project('legacy'),
    ])
    mocks.executeQuery.mockResolvedValue({ data: [], error: undefined })
    mocks.verifyAccessToken.mockResolvedValue(grant(WRITE))
  })

  it('answers 401 to every address without a valid token, real or not', async () => {
    mocks.verifyAccessToken.mockResolvedValue(null)
    for (const path of ['projects', `projects/${SHOP}`, 'projects/none', 'no/such/route']) {
      const { status, res } = await call('GET', path)
      expect(status).toBe(401)
      expect(res.getHeader('www-authenticate')).toMatch(/^Bearer/)
    }
    expect(mocks.getSocketProjects).not.toHaveBeenCalled()
  })

  it('lists projects under an ID the CLI accepts', async () => {
    const { status, body } = await call('GET', 'projects')
    expect(status).toBe(200)
    expect(body.map((item: { ref: string }) => item.ref)).toEqual([cliRefOf('default'), SHOP])
    expect(body[0]).toMatchObject({ socket_ref: 'default', organization_slug: 'acme' })
    for (const item of body) expect(item.ref).toMatch(/^[a-z]{20}$/)
  })

  it('hides every project a limited token was not given', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(WRITE, [SHOP]))
    expect((await call('GET', 'projects')).body).toHaveLength(1)

    // The same answer as for a project that does not exist
    const hidden = await call('GET', 'projects/default')
    const missing = await call('GET', 'projects/zzzzzzzzzzzzzzzzzzzz')
    expect(hidden.status).toBe(404)
    expect(hidden.body).toEqual(missing.body)
    expect(
      (await call('POST', 'projects/default/database/query', { query: 'select 1' })).status
    ).toBe(404)
    expect((await call('POST', `projects/${cliRefOf('default')}/cli/login-role`, {})).status).toBe(
      404
    )
    expect(mocks.executeQuery).not.toHaveBeenCalled()
    expect(mocks.createLoginRole).not.toHaveBeenCalled()

    expect((await call('GET', `projects/${SHOP}`)).status).toBe(200)
  })

  it('finds the first project by either form of its ID', async () => {
    expect((await call('GET', 'projects/default')).body.ref).toBe(cliRefOf('default'))
    expect((await call('GET', `projects/${cliRefOf('default')}`)).body.socket_ref).toBe('default')
  })

  it('gives the service key only to a token that may read it', async () => {
    const without = await call('GET', `projects/${SHOP}/api-keys`)
    expect(without.body.map((key: { name: string }) => key.name)).toEqual(['anon'])
    expect(JSON.stringify(without.body)).not.toContain('service-of')

    mocks.verifyAccessToken.mockResolvedValue(grant([...WRITE, 'api_keys_read']))
    const withIt = await call('GET', `projects/${SHOP}/api-keys`)
    expect(withIt.body).toContainEqual(
      expect.objectContaining({ name: 'service_role', api_key: `service-of-${SHOP}` })
    )
  })

  describe('SQL', () => {
    it('runs as the read-only role for a token that may only read', async () => {
      mocks.verifyAccessToken.mockResolvedValue(grant(READ))
      mocks.executeReadOnlySql.mockResolvedValue({ data: [], error: undefined })
      const { status } = await call('POST', 'projects/default/database/query', {
        query: 'delete from todos',
        read_only: false,
      })
      expect(status).toBe(201)
      expect(mocks.executeReadOnlySql).toHaveBeenLastCalledWith({
        query: 'delete from todos',
        parameters: undefined,
        caller: { token: 9 },
      })
      expect(mocks.executeQuery).not.toHaveBeenCalled()
    })

    it('writes for a token that may write, unless asked to read only', async () => {
      mocks.executeReadOnlySql.mockReset().mockResolvedValue({ data: [], error: undefined })
      await call('POST', 'projects/default/database/query', { query: 'select 1' })
      expect(mocks.executeQuery).toHaveBeenCalledTimes(1)
      expect(mocks.executeReadOnlySql).not.toHaveBeenCalled()
      await call('POST', 'projects/default/database/query', { query: 'select 1', read_only: true })
      await call('POST', 'projects/default/database/query/read-only', { query: 'select 1' })
      expect(mocks.executeReadOnlySql).toHaveBeenCalledTimes(2)
      expect(mocks.executeQuery).toHaveBeenCalledTimes(1)
    })

    it('passes on what the database said about the statement', async () => {
      const error = Object.assign(new Error('syntax error at or near "selec"'), {
        name: 'PgMetaDatabaseError',
      })
      mocks.executeQuery.mockResolvedValue({ data: undefined, error })
      const { status, body } = await call('POST', 'projects/default/database/query', {
        query: 'selec',
      })
      expect(status).toBe(400)
      expect(body.message).toContain('syntax error')
    })

    it('refuses a request without a statement', async () => {
      expect((await call('POST', 'projects/default/database/query', {})).status).toBe(400)
    })
  })

  describe('what needs the right to write', () => {
    beforeEach(() => mocks.verifyAccessToken.mockResolvedValue(grant(READ)))

    it('a database login for db push', async () => {
      const { status, body } = await call('POST', 'projects/default/cli/login-role', {
        read_only: false,
      })
      expect(status).toBe(403)
      expect(body.message).toContain('database_write')
      expect(mocks.createLoginRole).not.toHaveBeenCalled()
    })

    it('but a read-only login is fine', async () => {
      mocks.createLoginRole.mockResolvedValue({
        role: 'cli_login_x',
        password: 'p',
        ttl_seconds: 3600,
      })
      const { status } = await call('POST', 'projects/default/cli/login-role', { read_only: true })
      expect(status).toBe(201)
      expect(mocks.createLoginRole).toHaveBeenCalledWith({ tokenId: 9, readOnly: true })
    })

    it('applying a migration', async () => {
      const { status } = await call('POST', 'projects/default/database/migrations', {
        query: 'select 1',
      })
      expect(status).toBe(403)
      expect(mocks.applyAndTrackMigrations).not.toHaveBeenCalled()
    })
  })

  it('refuses a token that may not read the database', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(['projects_read']))
    expect((await call('GET', 'projects/default/types/typescript')).status).toBe(403)
    expect(
      (await call('POST', 'projects/default/database/query', { query: 'select 1' })).status
    ).toBe(403)
    expect((await call('GET', 'projects/default')).status).toBe(200)
  })

  it('generates types for the schemas asked for', async () => {
    mocks.generateTypescriptTypes.mockResolvedValue('export type Database = {}')
    const { status, body } = await call('GET', 'projects/default/types/typescript', undefined, {
      included_schemas: 'public, storage',
    })
    expect(status).toBe(200)
    expect(body).toEqual({ types: 'export type Database = {}' })
    expect(mocks.generateTypescriptTypes).toHaveBeenCalledWith(
      expect.objectContaining({ includedSchemas: ['public', 'storage'] })
    )
    const bad = await call('GET', 'projects/default/types/typescript', undefined, {
      included_schemas: 'public;drop',
    })
    expect(bad.status).toBe(400)
  })

  it('says where the database is only when the operator set it, and only for the first project', async () => {
    expect((await call('GET', 'projects/default/config/database/pooler')).body).toEqual([])

    vi.stubEnv('SOCKET_DB_PUBLIC_HOST', 'db.example.com')
    const { body } = await call('GET', 'projects/default/config/database/pooler')
    expect(body[0]).toMatchObject({
      database_type: 'PRIMARY',
      db_host: 'db.example.com',
      db_port: 5432,
      pool_mode: 'session',
      connection_string: 'postgresql://postgres:[YOUR-PASSWORD]@db.example.com:5432/postgres',
    })
    expect((await call('GET', `projects/${SHOP}/config/database/pooler`)).body).toEqual([])

    vi.stubEnv('SOCKET_DB_PUBLIC_HOST', 'db.example.com/x?sslmode=disable')
    expect((await call('GET', 'projects/default/config/database/pooler')).body).toEqual([])
  })

  it('leaves a paused project alone but still describes it', async () => {
    mocks.getSocketProjects.mockResolvedValue([project(SHOP, { status: 'INACTIVE' })])
    expect((await call('GET', `projects/${SHOP}`)).body.status).toBe('INACTIVE')
    const { status } = await call('POST', `projects/${SHOP}/database/query`, { query: 'select 1' })
    expect(status).toBe(503)
    expect(mocks.executeQuery).not.toHaveBeenCalled()
  })

  it('says plainly what it does not offer', async () => {
    const unknown = await call('GET', 'projects/default/vanity-subdomain')
    expect(unknown.status).toBe(501)
    expect(unknown.body.message).toContain('/v1/projects/default/vanity-subdomain')

    const method = await call('PUT', 'projects/default')
    expect(method.status).toBe(405)
  })

  it('does not tell the caller what went wrong inside', async () => {
    mocks.getSocketProjects.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'))
    const { status, body } = await call('GET', 'projects')
    expect(status).toBe(500)
    expect(JSON.stringify(body)).not.toContain('10.0.0.5')
  })

  it('names a permission for every route', () => {
    expect(managementRoutes.length).toBeGreaterThan(10)
    for (const route of managementRoutes) expect(route.needs).toBeTruthy()
  })

  it('writes a CLI profile without secrets', () => {
    const profile = cliProfile('https://socket.example.com/')
    expect(profile).toContain('api_url: https://socket.example.com\n')
    expect(profile).toContain('project_host: socket.example.com\n')
    expect(profile).toContain('name: socket-socket.example.com\n')
    expect(profile).not.toMatch(/key|secret|password/i)
  })
})

const fakeFetch = (status: number, body: unknown) =>
  vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }))

describe('the read routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    mocks.getSocketProjects.mockResolvedValue([project('default'), project(SHOP)])
    mocks.verifyAccessToken.mockResolvedValue(grant(READ))
    vi.stubGlobal('fetch', fakeFetch(200, []))
  })

  it('lists a project-scoped read route for the storage buckets', async () => {
    vi.stubGlobal('fetch', fakeFetch(200, [{ id: 'files', name: 'files', public: false }]))
    const { status, body } = await call('GET', 'projects/default/storage/buckets')
    expect(status).toBe(200)
    expect(body).toEqual([{ id: 'files', name: 'files', public: false }])
  })

  it('hides a project the token was not given, on a read route too', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ, [SHOP]))
    const { status } = await call('GET', 'projects/default/storage/buckets')
    expect(status).toBe(404)
  })

  it('returns PostgREST OpenAPI for database/openapi', async () => {
    vi.stubGlobal('fetch', fakeFetch(200, { openapi: '3.0.0', paths: {} }))
    const { status, body } = await call('GET', 'projects/default/database/openapi')
    expect(status).toBe(200)
    expect(body).toMatchObject({ openapi: '3.0.0' })
  })

  it('refuses a read route to a token without the read scope it needs', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(['projects_read']))
    const { status } = await call('GET', 'projects/default/database/openapi')
    expect(status).toBe(403)
  })

  it('leaves internal schemas out of database/context', async () => {
    mocks.fetchGet.mockImplementation(async (url: string) =>
      url.includes('/schemas')
        ? [{ name: 'public' }, { name: '_socket_metadata' }, { name: 'auth' }]
        : [
            { schema: 'public', name: 'todos' },
            { schema: '_socket_metadata', name: 'projects' },
            { schema: 'storage', name: 'objects' },
          ]
    )
    const { status, body } = await call('GET', 'projects/default/database/context')
    expect(status).toBe(200)
    expect(body.schemas).toEqual([{ name: 'public' }])
    expect(body.tables).toEqual([{ schema: 'public', name: 'todos' }])
  })

  // Every internal schema a real Socket stack creates must be hidden, so the list can't drift again.
  // This set was captured from a running stack (supabase/postgres:15.8.1.085 + Socket's db init)
  // plus the schemas the app's own migrations add at runtime (_socket_metadata, supabase_functions,
  // net, cron). Only a project's own schemas (public, and any the user made) may come back.
  it('hides every internal schema a fresh stack creates, including ai', async () => {
    const FRESH_STACK_INTERNAL = [
      'ai',
      '_socket_metadata',
      '_socket_guard',
      'supabase_functions',
      'supabase_migrations',
      'net',
      'cron',
      'auth',
      'storage',
      'storage_catalog',
      'storage_vectors',
      'realtime',
      'vault',
      'extensions',
      'graphql',
      'graphql_public',
      'pgbouncer',
      'pgsodium',
      'pgsodium_masks',
      'pgboss_v12',
      'pgmq',
      'pgtle',
      'etl',
      'information_schema',
      'pg_catalog',
      'pg_toast',
      '_analytics',
      '_realtime',
    ]
    const userSchemas = ['public', 'app']
    mocks.fetchGet.mockImplementation(async (url: string) =>
      url.includes('/schemas')
        ? [...FRESH_STACK_INTERNAL, ...userSchemas].map((name) => ({ name }))
        : FRESH_STACK_INTERNAL.concat(userSchemas).map((schema) => ({ schema, name: 't' }))
    )
    const { status, body } = await call('GET', 'projects/default/database/context')
    expect(status).toBe(200)
    // none of the internal schemas survive — in particular `ai`
    const returnedSchemas = body.schemas.map((s: { name: string }) => s.name)
    expect(returnedSchemas).toEqual(userSchemas)
    expect(returnedSchemas).not.toContain('ai')
    expect(body.tables.map((t: { schema: string }) => t.schema)).toEqual(userSchemas)
    // guard against future drift: every fresh-stack internal schema is in the hidden set
    for (const internal of FRESH_STACK_INTERNAL) {
      expect(returnedSchemas).not.toContain(internal)
    }
  })

  it('returns one migration, or 404 when there is none', async () => {
    mocks.getMigration.mockResolvedValueOnce({
      data: { version: '20260101000000', name: 'init', statements: ['create table t()'] },
      error: undefined,
    })
    const found = await call('GET', 'projects/default/database/migrations/20260101000000')
    expect(found.status).toBe(200)
    expect(found.body).toMatchObject({ version: '20260101000000', name: 'init' })
    // A read token never receives the migration's own SQL (it can hold a password)
    expect(found.body).not.toHaveProperty('statements')

    mocks.getMigration.mockResolvedValueOnce({ data: undefined, error: undefined })
    const missing = await call('GET', 'projects/default/database/migrations/19990101000000')
    expect(missing.status).toBe(404)
  })

  // Every read route must answer from the project named in the address, never another project.
  // The stack the dispatcher sets (getProjectStack(ref)) carries apiUrl `kong-of-<ref>` and the
  // async-local currentStack() the handlers read, so here each backend answers per that ref and
  // we assert a request for one project never sees the other's bucket, table or migration.
  it('keeps each read route to the project in the address, never another (no cross-project leak)', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ)) // a token allowed both projects
    // storage + openapi: serviceGet hits `${currentStack().apiUrl}...`, so the host names the ref
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const ref = new URL(url).host.replace(/^kong-of-/, '')
        const body = url.includes('/storage/v1/bucket')
          ? [{ id: ref, name: `bucket-of-${ref}` }]
          : { openapi: '3.0.0', info: { title: `api-of-${ref}` } }
        return { ok: true, status: 200, text: async () => JSON.stringify(body) }
      })
    )
    // context + migrations go through one pg-meta URL, disambiguated by the per-project connection
    // header; the async-local currentStack() proves which project the handler is running for
    mocks.fetchGet.mockImplementation(async (url: string) =>
      url.includes('/schemas')
        ? [{ name: 'public' }]
        : [{ schema: 'public', name: `todos-of-${currentStack().ref}` }]
    )
    mocks.getMigration.mockImplementation(async () => ({
      data: { version: '1', name: `mig-of-${currentStack().ref}` },
      error: undefined,
    }))

    for (const ref of ['default', SHOP]) {
      const buckets = await call('GET', `projects/${ref}/storage/buckets`)
      expect(buckets.body).toEqual([{ id: ref, name: `bucket-of-${ref}` }])

      const openapi = await call('GET', `projects/${ref}/database/openapi`)
      expect(openapi.body).toMatchObject({ info: { title: `api-of-${ref}` } })

      const context = await call('GET', `projects/${ref}/database/context`)
      expect(context.body.tables).toEqual([{ schema: 'public', name: `todos-of-${ref}` }])

      const migration = await call('GET', `projects/${ref}/database/migrations/1`)
      expect(migration.body).toMatchObject({ name: `mig-of-${ref}` })
    }
    // the SHOP requests must never have reached the default project's service host
    const hosts = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map(
      ([u]) => new URL(u as string).host
    )
    expect(hosts).toContain(`kong-of-${SHOP}`)
    expect(new Set(hosts).size).toBe(2) // one host per project, never crossed
  })
})
