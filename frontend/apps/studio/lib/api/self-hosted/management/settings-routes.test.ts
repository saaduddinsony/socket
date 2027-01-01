import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMocks } from 'node-mocks-http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ACCESS_TOKEN_LEVELS } from '../access-tokens'
import { handleManagementRequest, managementRoutes } from './api'

const mocks = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
  createSocketProject: vi.fn(),
  updateSocketProject: vi.fn(),
  deleteSocketProject: vi.fn(),
  syncGatewayKeys: vi.fn(),
  getSocketProjects: vi.fn(),
  /** What the statements were, and what each kind answers */
  sql: vi.fn(),
  settings: new Map<string, unknown>(),
  applyStorageEnv: vi.fn(),
}))

vi.mock('../access-tokens', async (original) => ({
  ...(await original<typeof import('../access-tokens')>()),
  verifyAccessToken: mocks.verifyAccessToken,
}))
vi.mock('../storage-settings-files', () => ({
  assertStorageSettingsAvailable: vi.fn(),
  applyStorageEnv: mocks.applyStorageEnv,
}))
vi.mock('../query', () => ({ executeQuery: mocks.sql }))
vi.mock('../generate-types', () => ({ generateTypescriptTypes: vi.fn() }))
vi.mock('../migrations', () => ({
  applyAndTrackMigrations: vi.fn(),
  listMigrationVersions: vi.fn(),
}))
vi.mock('../util', () => ({ pgMetaHeaders: () => ({}) }))
vi.mock('./login-role', () => ({ createLoginRole: vi.fn() }))
vi.mock('../read-only-sql', () => ({ executeReadOnlySql: vi.fn() }))
vi.mock('../project-settings', async (original) => ({
  ...(await original<typeof import('../project-settings')>()),
  ensureProjectSettingsTable: vi.fn(),
  getProjectSetting: vi.fn(async (ref: string, key: string) => mocks.settings.get(`${ref}/${key}`)),
  setProjectSetting: vi.fn(async (ref: string, key: string, value: unknown) => {
    mocks.settings.set(`${ref}/${key}`, value)
  }),
}))
vi.mock('../metadata', () => ({
  getSocketProjects: mocks.getSocketProjects,
  getSocketOrganizations: vi.fn().mockResolvedValue([{ id: 1, slug: 'acme', name: 'Acme' }]),
  getSocketUserProfile: vi.fn(),
  refreshSocketProjectStatus: vi.fn().mockResolvedValue(null),
  createSocketProject: mocks.createSocketProject,
  updateSocketProject: mocks.updateSocketProject,
  deleteSocketProject: mocks.deleteSocketProject,
  syncGatewayKeys: mocks.syncGatewayKeys,
  getProjectStack: vi.fn(async (ref: string) => ({
    ref,
    kind: ref === 'default' ? 'default' : 'stack',
    anonKey: `anon-of-${ref}`,
    serviceKey: `service-of-${ref}`,
    postgresPassword: 'the-password-it-has',
    services: {},
  })),
}))

const SHOP = 'ripfktagiynlyjvlcmlq'
const KEY_ID = '7f0c2f0e-6c1c-4a53-9a2b-1c36b7a4b3aa'
const project = (ref: string, extra = {}) => ({
  id: ref === 'default' ? 1 : 2,
  ref,
  name: ref,
  organization_id: 1,
  status: 'ACTIVE_HEALTHY',
  region: 'local',
  inserted_at: '2026-01-01T00:00:00Z',
  ...(ref === 'default'
    ? {}
    : {
        stack_kind: 'stack',
        db_password: 'p',
        jwt_secret: 's',
        anon_key: 'a',
        service_role_key: 'k',
      }),
  ...extra,
})

const token = (permissions: readonly string[], projectRefs: string[] | null = null) =>
  mocks.verifyAccessToken.mockResolvedValue({
    id: 9,
    name: 't',
    projectRefs,
    permissions,
  })

async function call(
  method: string,
  address: string,
  body?: unknown,
  query: Record<string, string | string[]> = {}
) {
  const { req, res } = createMocks({
    method: method as 'GET',
    headers: { authorization: `Bearer sbp_${'a'.repeat(40)}` },
    body: body as Record<string, unknown>,
    query,
  })
  await handleManagementRequest(req, res, address.split('/').filter(Boolean))
  const text = res._getData()
  return {
    status: res._getStatusCode(),
    body: text ? JSON.parse(text) : undefined,
  }
}

const secretKey = async (key: string) => {
  const { sealSecret } = await import('../project-settings')
  const { apiKeyPurpose } = await import('../api-keys')
  return {
    id: KEY_ID,
    project_ref: SHOP,
    type: 'secret',
    name: 'server',
    description: null,
    prefix: key.slice(0, 15),
    key_hash: 'h'.repeat(64),
    key_sealed: sealSecret(key, apiKeyPurpose({ project_ref: SHOP, type: 'secret' })),
    inserted_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }
}

let folder: string

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  mocks.settings.clear()
  folder = mkdtempSync(path.join(os.tmpdir(), 'socket-auth-'))
  vi.stubEnv('AUTH_CONFIG_DIR', folder)
  vi.stubEnv('SOCKET_ENCRYPTION_KEY', 'test-only')
  mocks.getSocketProjects.mockResolvedValue([project('default'), project(SHOP)])
  mocks.sql.mockResolvedValue({ data: [], error: undefined })
  mocks.syncGatewayKeys.mockResolvedValue(undefined)
  token(ACCESS_TOKEN_LEVELS.manage)
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

describe('who may change a project', () => {
  const changes = managementRoutes.filter(({ needs }) =>
    /^(projects|settings|api_keys)_write$/.test(needs)
  )

  it('covers the routes that change something', () => {
    expect(changes.map(({ method, path }) => `${method} ${path}`)).toEqual(
      expect.arrayContaining([
        'POST /v1/projects',
        'PATCH /v1/projects/{ref}',
        'DELETE /v1/projects/{ref}',
        'POST /v1/projects/{ref}/api-keys',
        'DELETE /v1/projects/{ref}/api-keys/{id}',
        'PUT /v1/projects/{ref}/api-keys/legacy',
        'PATCH /v1/projects/{ref}/config/auth',
        'PATCH /v1/projects/{ref}/config/storage',
        'PATCH /v1/projects/{ref}/postgrest',
      ])
    )
  })

  // Every token made before this level existed has one of these three
  it.each(['read', 'write', 'full'] as const)(
    'refuses a token of the level "%s"',
    async (level) => {
      token(ACCESS_TOKEN_LEVELS[level])
      for (const { method, path } of changes) {
        const address = path.replace('/v1/', '').replace('{ref}', SHOP).replace('{id}', KEY_ID)
        const { status, body } = await call(method, address, { name: 'x' })
        expect([method, path, status]).toEqual([method, path, 403])
        expect(body.message).toMatch(/_write/)
      }
      expect(mocks.sql).not.toHaveBeenCalled()
      expect(mocks.createSocketProject).not.toHaveBeenCalled()
      expect(mocks.deleteSocketProject).not.toHaveBeenCalled()
    }
  )

  it('gives the level for Terraform no SQL', async () => {
    const { status } = await call('POST', `projects/${SHOP}/database/query`, {
      query: 'select 1',
    })
    expect(status).toBe(403)
    expect(ACCESS_TOKEN_LEVELS.manage.join()).not.toContain('database')
  })
})

describe('projects', () => {
  const wanted = {
    name: ' Shop ',
    organization_slug: 'acme',
    db_pass: 'a-long-enough-password',
    region_selection: { type: 'specific', code: 'eu-west-1' },
  }

  it('creates one with the password and the region that were asked for', async () => {
    mocks.createSocketProject.mockResolvedValue(
      project(SHOP, { name: 'Shop', region: 'eu-west-1', status: 'COMING_UP' })
    )
    const { status, body } = await call('POST', 'projects', wanted)
    expect(status).toBe(201)
    expect(body).toMatchObject({
      id: SHOP,
      name: 'Shop',
      region: 'eu-west-1',
      organization_id: 'acme',
      status: 'COMING_UP',
    })
    expect(JSON.stringify(body)).not.toContain('password')
    expect(mocks.createSocketProject).toHaveBeenCalledWith({
      name: 'Shop',
      organizationSlug: 'acme',
      dbPassword: 'a-long-enough-password',
      region: 'eu-west-1',
    })
  })

  it.each([
    [
      'an organization that is not there',
      { organization_slug: 'other' },
      /no organization "other"/,
    ],
    ['a size', { desired_instance_size: 'large' }, /no instance size/],
    ['no name', { name: ' ' }, /name is required/],
    ['no password', { db_pass: undefined }, /db_pass is required/],
    ['a region with odd letters', { region_selection: { code: "x'; --" } }, /region/],
  ])('refuses %s instead of ignoring it', async (_what, change, message) => {
    const { status, body } = await call('POST', 'projects', {
      ...wanted,
      ...change,
    })
    expect(status).toBe(400)
    expect(body.message).toMatch(message)
    expect(mocks.createSocketProject).not.toHaveBeenCalled()
  })

  it('lets a token for some projects create none', async () => {
    token(ACCESS_TOKEN_LEVELS.manage, [SHOP])
    expect((await call('POST', 'projects', wanted)).status).toBe(403)
    expect((await call('DELETE', 'projects/default')).status).toBe(404)
    expect(mocks.createSocketProject).not.toHaveBeenCalled()
  })

  it('renames and deletes, also while the project is paused', async () => {
    mocks.getSocketProjects.mockResolvedValue([project(SHOP, { status: 'INACTIVE' })])
    mocks.updateSocketProject.mockResolvedValue(project(SHOP, { name: 'New' }))
    expect((await call('PATCH', `projects/${SHOP}`, { name: 'New' })).body).toEqual({
      id: 2,
      ref: SHOP,
      name: 'New',
    })
    expect((await call('DELETE', `projects/${SHOP}`)).status).toBe(200)
    expect(mocks.deleteSocketProject).toHaveBeenCalledWith(SHOP)
  })

  it('never deletes the first project', async () => {
    const { status, body } = await call('DELETE', 'projects/default')
    expect(status).toBe(400)
    expect(body.message).toMatch(/first project/)
    expect(mocks.deleteSocketProject).not.toHaveBeenCalled()
  })

  it('takes the password a database has, and refuses another one', async () => {
    const address = `projects/${SHOP}/database/password`
    expect((await call('PATCH', address, { password: 'the-password-it-has' })).status).toBe(200)
    expect((await call('PATCH', address, { password: 'another-password-xx' })).status).toBe(501)
  })
})

describe('API keys', () => {
  it('shows a secret key whole only when asked, to a token that may read it', async () => {
    const row = await secretKey('sb_secret_abcdefghijklmnop')
    mocks.sql.mockResolvedValue({ data: [row], error: undefined })
    const address = `projects/${SHOP}/api-keys/${KEY_ID}`

    expect((await call('GET', address, undefined, { reveal: 'true' })).body).toMatchObject({
      api_key: 'sb_secret_abcdefghijklmnop',
      secret_jwt_template: { role: 'service_role' },
    })
    expect(JSON.stringify((await call('GET', address)).body)).not.toContain('abcdefghijklmnop')

    token(ACCESS_TOKEN_LEVELS.write)
    expect((await call('GET', address, undefined, { reveal: 'true' })).status).toBe(404)
    const list = await call('GET', `projects/${SHOP}/api-keys`, undefined, {
      reveal: 'true',
    })
    expect(list.body.map((key: { name: string }) => key.name)).toEqual(['anon'])
  })

  it('tells the gateway about a new key and a deleted one', async () => {
    const row = await secretKey('sb_secret_abcdefghijklmnop')
    mocks.sql.mockResolvedValue({ data: [row], error: undefined })
    const made = await call('POST', `projects/${SHOP}/api-keys`, {
      name: 'server',
      type: 'secret',
      secret_jwt_template: { role: 'service_role' },
    })
    expect(made.status).toBe(201)
    expect(made.body.api_key).toBe('sb_secret_abcdefghijklmnop')
    expect((await call('DELETE', `projects/${SHOP}/api-keys/${KEY_ID}`)).status).toBe(200)
    expect(mocks.syncGatewayKeys).toHaveBeenCalledTimes(2)
  })

  it('makes no key when the gateway cannot learn about it', async () => {
    const row = await secretKey('sb_secret_abcdefghijklmnop')
    mocks.sql.mockResolvedValue({ data: [row], error: undefined })
    mocks.syncGatewayKeys.mockRejectedValue(new Error('refused'))
    const { status } = await call('POST', `projects/${SHOP}/api-keys`, {
      name: 'server',
      type: 'secret',
    })
    expect(status).toBe(503)
    expect(mocks.sql.mock.lastCall?.[0].query).toMatch(/^DELETE FROM _socket_metadata.api_keys/)
  })

  it('refuses a key for another role, which it would not get', async () => {
    const { status } = await call('POST', `projects/${SHOP}/api-keys`, {
      name: 'server',
      type: 'secret',
      secret_jwt_template: { role: 'reporting' },
    })
    expect(status).toBe(400)
  })

  it('turns the first keys off only when there are new ones', async () => {
    const address = `projects/${SHOP}/api-keys/legacy`
    expect((await call('GET', address)).body).toEqual({ enabled: true })
    const refused = await call('PUT', address, undefined, { enabled: 'false' })
    expect(refused.status).toBe(400)
    expect(refused.body.message).toMatch(/Create a publishable and a secret key first/)
    expect((await call('PUT', address, undefined, { enabled: 'true' })).body).toEqual({
      enabled: true,
    })
    expect((await call('PUT', address, undefined, { enabled: 'maybe' })).status).toBe(400)
  })
})

describe('the Data API', () => {
  beforeEach(() => {
    mocks.sql.mockImplementation(async ({ query }: { query: string }) =>
      query.includes('rolconfig')
        ? {
            data: [{ config: [], schemas: ['public', 'storage', 'extensions'] }],
            error: undefined,
          }
        : { data: [], error: undefined }
    )
  })
  const address = `projects/${SHOP}/postgrest`

  it('gives the lists back as they were written', async () => {
    const { status, body } = await call('PATCH', address, {
      db_schema: 'public, storage',
      db_extra_search_path: 'public,extensions',
      max_rows: 500,
    })
    expect(status).toBe(200)
    expect(body).toMatchObject({
      db_schema: 'public, storage',
      db_extra_search_path: 'public,extensions',
      max_rows: 500,
    })
    // Changed elsewhere since: the text that no longer fits is not shown
    mocks.sql.mockResolvedValue({
      data: [{ config: ['pgrst.db_schemas=public'], schemas: ['public'] }],
      error: undefined,
    })
    expect((await call('GET', address)).body.db_schema).toBe('public')
  })

  it('refuses what it cannot do', async () => {
    expect((await call('PATCH', address, { db_schema: 'nope' })).body.message).toMatch(
      /does not exist/
    )
    expect((await call('PATCH', address, { db_pool: 10 })).status).toBe(400)
  })
})

describe('Auth and storage', () => {
  it('saves Auth settings and never gives a secret back', async () => {
    const address = 'projects/default/config/auth'
    const { status, body } = await call('PATCH', address, {
      site_url: 'https://shop.example.com',
      jwt_exp: 7200,
      external_github_enabled: true,
      external_github_client_id: 'client',
      external_github_secret: 'very-secret',
      smtp_pass: 'mail-secret',
      smtp_port: '2525',
      security_update_password_require_reauthentication: true,
    })
    expect(status).toBe(200)
    expect(body).toMatchObject({
      site_url: 'https://shop.example.com',
      jwt_exp: 7200,
      external_github_enabled: true,
      external_github_client_id: 'client',
      external_github_secret: null,
      smtp_pass: null,
      // Text in this one place, as the provider expects
      smtp_port: '2525',
      security_update_password_require_reauthentication: true,
    })
    const read = await call('GET', address)
    expect(read.body.jwt_exp).toBe(7200)
    expect(JSON.stringify(read.body)).not.toMatch(/very-secret|mail-secret/)
  })

  it('refuses an Auth setting it does not have', async () => {
    const { status, body } = await call('PATCH', 'projects/default/config/auth', {
      nimbus_mode: 'x',
    })
    expect(status).toBe(400)
    expect(body.message).toMatch(/Nothing was saved/)
  })

  it('shows Auth settings only to a token that may change them', async () => {
    token(ACCESS_TOKEN_LEVELS.full)
    expect((await call('GET', 'projects/default/config/auth')).status).toBe(403)
  })

  it('changes nothing in storage when nothing is different', async () => {
    const address = `projects/${SHOP}/config/storage`
    const { body } = await call('GET', address)
    expect(body.features.imageTransformation).toEqual({ enabled: false })
    expect((await call('PATCH', address, { fileSizeLimit: body.fileSizeLimit })).status).toBe(200)
    expect(mocks.applyStorageEnv).not.toHaveBeenCalled()
    // Every project has a limit of its own
    const changed = await call('PATCH', address, { fileSizeLimit: 1000 })
    expect(changed).toMatchObject({ status: 200, body: { fileSizeLimit: 1000 } })
    expect(mocks.applyStorageEnv).toHaveBeenCalledWith(
      expect.objectContaining({ FILE_SIZE_LIMIT: 1000, UPLOAD_FILE_SIZE_LIMIT: 1000 })
    )
    expect(mocks.settings.has('default/storage')).toBe(false)
    // Image resizing is a service of its own there
    expect(
      (await call('PATCH', address, { features: { imageTransformation: { enabled: true } } }))
        .status
    ).toBe(409)
    expect(
      (
        await call('PATCH', address, {
          features: { icebergCatalog: { enabled: true } },
        })
      ).status
    ).toBe(400)
  })
})

describe('what Terraform asks besides', () => {
  it('finds no sizes and no settings Socket does not have', async () => {
    expect((await call('GET', `projects/${SHOP}/billing/addons`)).body).toEqual({
      selected_addons: [],
      available_addons: [],
    })
    // 404 lets the provider leave them out, 501 stops it from pretending
    for (const path of ['config/database/postgres', 'ssl-enforcement', 'network-restrictions']) {
      expect((await call('GET', `projects/${SHOP}/${path}`)).status).toBe(404)
    }
    expect((await call('PUT', `projects/${SHOP}/ssl-enforcement`, {})).status).toBe(501)
  })

  it('asks each service whether it answers', async () => {
    const fetching = vi.spyOn(globalThis, 'fetch').mockImplementation(async (address) => {
      if (String(address).includes('-rest:')) throw new Error('ECONNREFUSED')
      return new Response('', {
        status: String(address).includes('-storage:') ? 503 : 200,
      })
    })
    const { body } = await call('GET', `projects/${SHOP}/health`, undefined, {
      services: ['auth', 'rest,storage', 'db'],
    })
    expect(body.map(({ name, status }: any) => [name, status])).toEqual([
      ['auth', 'ACTIVE_HEALTHY'],
      ['rest', 'UNHEALTHY'],
      ['storage', 'UNHEALTHY'],
      ['db', 'ACTIVE_HEALTHY'],
    ])
    expect(fetching).toHaveBeenCalledWith(
      `http://socket-${SHOP}-auth:9999/health`,
      expect.anything()
    )
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED')
    fetching.mockRestore()
    expect(
      (
        await call('GET', `projects/${SHOP}/health`, undefined, {
          services: 'nope',
        })
      ).status
    ).toBe(400)
  })
})
