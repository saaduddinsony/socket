import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getIntegrationSecrets } from './secrets'
import {
  connectVercel,
  disconnectVercel,
  getVercelState,
  sendToVercel,
  VercelConflictError,
} from './vercel'
import { apiKeyPurpose } from '../api-keys'
import { sealSecret } from '../project-settings'
import { runWithProjectStack, type ProjectStack } from '../project-stack'

const mocks = vi.hoisted(() => ({ pooler: vi.fn(), legacy: vi.fn(), rows: vi.fn() }))
vi.mock('../api-keys', async (original) => ({
  ...(await original<typeof import('../api-keys')>()),
  legacyKeysEnabled: mocks.legacy,
  listApiKeyRows: mocks.rows,
}))
vi.mock('../pooler', () => ({ getPoolerStatus: mocks.pooler }))

const TOKEN = 'vercel-token-of-a-test-account'
const SHOP: ProjectStack = {
  ref: 'shop',
  publicId: 'shop',
  kind: 'stack',
  postgresHost: 'socket-shop-db',
  postgresPort: 5432,
  postgresPassword: 'database-password',
  postgresDatabase: 'postgres',
  apiUrl: 'http://kong:8000/projects/shop',
  publicUrl: 'https://socket.example.com/projects/shop',
  anonKey: 'anon-key',
  serviceKey: 'service-key',
  jwtSecret: 'jwt-secret-of-the-project',
}
const asShop = <T>(run: () => Promise<T>, change: Partial<ProjectStack> = {}) =>
  runWithProjectStack({ ...SHOP, ...change }, run)

type Env = {
  id: string
  key: string
  value: string
  type: string
  target: string[]
  visibility?: string
}

/** Vercel, as far as this needs it */
let envs: Env[]
let requests: { method: string; path: string; query: URLSearchParams; auth: string | null }[]
let nextId = 0

async function vercel(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input))
  expect(url.origin).toBe('https://api.vercel.com')
  const method = init.method ?? 'GET'
  const auth = new Headers(init.headers).get('authorization')
  requests.push({ method, path: url.pathname, query: url.searchParams, auth })
  if (auth !== `Bearer ${TOKEN}`) {
    return Response.json(
      { error: { code: 'forbidden', message: 'Not authorized' } },
      { status: 403 }
    )
  }
  if (url.pathname === '/v2/teams') {
    return Response.json({ teams: [{ id: 'team_1', name: 'Acme', slug: 'acme' }] })
  }
  if (url.pathname === '/v2/user') return Response.json({ user: { username: 'someone' } })
  if (url.pathname === '/v9/projects/prj_1') return Response.json({ id: 'prj_1', name: 'web' })
  if (url.pathname === '/v9/projects/prj_1/env') return Response.json({ envs })
  if (url.pathname === '/v10/projects/prj_1/env' && method === 'POST') {
    const created = (JSON.parse(String(init.body)) as Omit<Env, 'id'>[]).map((wanted) => {
      const existing = envs.find(({ key }) => key === wanted.key)
      if (existing) return Object.assign(existing, wanted)
      const made = { ...wanted, id: `env_${++nextId}` }
      envs.push(made)
      return made
    })
    return Response.json({ created, failed: [] }, { status: 201 })
  }
  const id = /^\/v9\/projects\/prj_1\/env\/(.+)$/.exec(url.pathname)?.[1]
  if (id && method === 'DELETE') {
    const found = envs.some((env) => env.id === id)
    envs = envs.filter((env) => env.id !== id)
    return found
      ? Response.json({})
      : Response.json({ error: { message: 'Not found' } }, { status: 404 })
  }
  return Response.json({ error: { message: `No ${url.pathname}` } }, { status: 404 })
}

let folder: string
beforeEach(async () => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'socket-vercel-'))
  vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', folder)
  vi.stubGlobal('fetch', vi.fn(vercel))
  envs = []
  requests = []
  mocks.legacy.mockResolvedValue(true)
  mocks.rows.mockResolvedValue([])
  mocks.pooler.mockResolvedValue({ state: 'off', outside: null })
  await asShop(() => connectVercel('shop', { token: TOKEN, teamId: 'team_1' }))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(folder, { recursive: true, force: true })
})

const send = (more: Record<string, unknown> = {}, change?: Partial<ProjectStack>) =>
  asShop(
    () => sendToVercel('shop', { projectId: 'prj_1', targets: ['production', 'preview'], ...more }),
    change
  )
const valueOf = (key: string) => envs.find((env) => env.key === key)?.value

describe('the Vercel connection', () => {
  it('refuses a token Vercel refuses, and saves nothing', async () => {
    await expect(
      asShop(() => connectVercel('blog', { token: 'another-token-altogether' }))
    ).rejects.toThrow(/Vercel refused the access token/)
    expect(getIntegrationSecrets('blog', 'vercel')).toBeUndefined()
    await expect(
      asShop(() => connectVercel('blog', { token: TOKEN, teamId: 'team_2' }))
    ).rejects.toThrow(/does not reach that team/)
  })

  it('never shows the token or a value on the page', async () => {
    await send()
    const text = JSON.stringify(await asShop(() => getVercelState('shop')))
    for (const secret of [TOKEN, 'service-key', 'database-password', 'anon-key']) {
      expect(text).not.toContain(secret)
    }
    expect(text).toContain('SUPABASE_SERVICE_ROLE_KEY')
  })

  it('sends the newest key made in the dashboard, opened the way it was sealed', async () => {
    vi.stubEnv('SOCKET_ENCRYPTION_KEY', 'test-only')
    const row = (type: 'publishable' | 'secret', key: string) => ({
      ...{ id: key, project_ref: 'shop', type, name: 'app', description: null, prefix: 'sb_' },
      ...{ key_hash: 'h'.repeat(64), inserted_at: '2026-01-01', updated_at: '2026-01-01' },
      key_sealed: sealSecret(key, apiKeyPurpose({ project_ref: 'shop', type })),
    })
    mocks.rows.mockResolvedValue([
      row('secret', 'sb_secret_older'),
      row('secret', 'sb_secret_newest'),
      row('publishable', 'sb_publishable_one'),
    ])
    await send()
    expect(valueOf('SUPABASE_SECRET_KEY')).toBe('sb_secret_newest')
    expect(valueOf('SUPABASE_PUBLISHABLE_KEY')).toBe('sb_publishable_one')
  })

  it('sends the names that Supabase templates read, secrets as secrets', async () => {
    await send()
    expect(valueOf('NEXT_PUBLIC_SUPABASE_URL')).toBe('https://socket.example.com/projects/shop')
    expect(valueOf('NEXT_PUBLIC_SUPABASE_ANON_KEY')).toBe('anon-key')
    expect(valueOf('SUPABASE_SERVICE_ROLE_KEY')).toBe('service-key')
    for (const { key, type, visibility, value } of envs) {
      const secret = value === 'service-key'
      expect([key, type, visibility]).toEqual([
        key,
        secret ? 'sensitive' : 'plain',
        secret ? 'secret' : 'config',
      ])
      // Whatever starts this way ends up in every visitor's browser
      if (secret) expect(key).not.toMatch(/^NEXT_PUBLIC_/)
    }
    expect(JSON.stringify(envs)).not.toContain('jwt-secret-of-the-project')
    expect(envs.some(({ key }) => key.startsWith('POSTGRES'))).toBe(false)
    expect(
      requests.every(
        ({ path, query }) => /user|teams/.test(path) || query.get('teamId') === 'team_1'
      )
    ).toBe(true)
  })

  it('adds the database only while the pooler is open to the outside', async () => {
    mocks.pooler.mockResolvedValue({
      state: 'running',
      outside: { host: 'socket.example.com', transactionPort: 6543, sessionPort: 6432 },
    })
    await send()
    expect(valueOf('POSTGRES_URL')).toBe(
      'postgres://postgres:database-password@socket.example.com:6543/postgres?sslmode=require'
    )
    expect(envs.find(({ key }) => key === 'POSTGRES_PASSWORD')?.type).toBe('sensitive')

    // Closed again: what no longer works is taken away
    mocks.pooler.mockResolvedValue({ state: 'off', outside: null })
    await send()
    expect(envs.some(({ key }) => key.startsWith('POSTGRES'))).toBe(false)
  })

  it('asks before it replaces what somebody else set', async () => {
    envs = [
      { id: 'theirs', key: 'SUPABASE_URL', value: 'old', type: 'plain', target: ['production'] },
    ]
    const error = await send().catch((error) => error)
    expect(error).toBeInstanceOf(VercelConflictError)
    expect(error.variables).toEqual(['SUPABASE_URL'])
    expect(envs).toHaveLength(1)
    expect(valueOf('SUPABASE_URL')).toBe('old')

    await send({ replace: true })
    expect(valueOf('SUPABASE_URL')).toBe('https://socket.example.com/projects/shop')
    // Its own ones need no question
    await send()
  })

  it('leaves an environment alone that was not chosen', async () => {
    envs = [
      {
        id: 'theirs',
        key: 'SUPABASE_URL',
        value: 'old',
        type: 'plain',
        target: ['development', 'preview'],
      },
    ]
    await expect(send({ replace: true })).rejects.toThrow(/did not choose/)
    expect(valueOf('SUPABASE_URL')).toBe('old')
  })

  it('says when the keys changed, and takes away names of an earlier prefix', async () => {
    await send()
    const state = (change?: Partial<ProjectStack>) => asShop(() => getVercelState('shop'), change)
    expect((await state()).link?.upToDate).toBe(true)
    expect((await state({ anonKey: 'new-key' })).link?.upToDate).toBe(false)

    await send({ publicPrefix: 'VITE_' })
    expect(valueOf('VITE_SUPABASE_URL')).toBeTruthy()
    expect(valueOf('NEXT_PUBLIC_SUPABASE_URL')).toBeUndefined()
  })

  it('sends nothing Vercel could not use', async () => {
    await expect(send({}, { publicUrl: 'http://localhost:8000' })).rejects.toThrow(/cannot reach/)
    await expect(send({ targets: [] })).rejects.toThrow(/at least one environment/)
    await expect(send({ publicPrefix: 'next public' })).rejects.toThrow(/prefix/)
    expect(envs).toHaveLength(0)
  })

  it('forgets the token, and removes only its own variables when asked', async () => {
    await send()
    envs.push({ id: 'theirs', key: 'OTHER', value: 'x', type: 'plain', target: ['production'] })
    await asShop(() => disconnectVercel('shop', true))
    expect(envs.map(({ key }) => key)).toEqual(['OTHER'])
    expect(getIntegrationSecrets('shop', 'vercel')).toBeUndefined()
  })
})
