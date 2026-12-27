import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getSocketProjectServices,
  setSocketProjectServices,
  syncProjectStacks,
} from './metadata'
import { executeQuery } from './query'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))

const offered = [
  { name: 'realtime', label: 'Realtime', description: '', memoryMb: 0, available: true, missing: [] },
  { name: 'images', label: 'Image resizing', description: '', memoryMb: 20, available: true, missing: [] },
  { name: 'ai', label: 'AI', description: '', memoryMb: 1000, available: true, missing: [] },
]

const stackProject = (more = {}) => ({
  id: 2,
  ref: 'abcdefghij',
  name: 'Shop',
  status: 'ACTIVE_HEALTHY',
  stack_kind: 'stack',
  db_password: 'db-password-of-the-project',
  jwt_secret: 'jwt-secret-of-the-project',
  anon_key: 'anon-key-of-the-project',
  service_role_key: 'service-key-of-the-project',
  removed_at: null,
  services: { realtime: true, images: true, ai: false },
  ...more,
})

type Call = { method: string; path: string; body: any }
let calls: Call[]
let rows: { project: Record<string, any> | null; secrets: Record<string, string> | null }
let updates: { query: string; parameters?: unknown[] }[]
let helper: (call: Call) => { status?: number; body: unknown } | undefined

const running = { state: 'running', health: 'healthy' }
const helperStatus = (services: Record<string, string>, serviceJob: unknown = null) => ({
  containers: { db: running, auth: running, rest: running, storage: running },
  job: null,
  serviceJob,
  services: Object.fromEntries(
    Object.entries(services).map(([name, state]) => [name, { state, available: true }])
  ),
})

describe('the services of a project', () => {
  beforeEach(() => {
    calls = []
    updates = []
    rows = { project: stackProject(), secrets: null }
    helper = () => undefined
    vi.stubEnv('SOCKET_PROVISIONER_URL', 'http://provisioner:3002')
    vi.stubEnv('AUTH_JWT_SECRET', 'default-jwt-secret')
    vi.stubEnv('SUPABASE_PUBLIC_URL', 'https://api.example.com')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const call = {
          method: init.method ?? 'GET',
          path: new URL(url).pathname,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        }
        calls.push(call)
        const custom = helper(call)
        const answer =
          custom ??
          (call.path === '/services'
            ? { body: { services: offered } }
            : call.method === 'GET'
              ? { body: helperStatus({ realtime: 'running', images: 'running', ai: 'off' }) }
              : { body: { started: true } })
        const status = answer.status ?? 200
        return { ok: status < 400, status, json: async () => answer.body } as Response
      })
    )
    vi.mocked(executeQuery).mockReset()
    vi.mocked(executeQuery).mockImplementation((async ({
      query,
      parameters,
    }: {
      query: string
      parameters?: unknown[]
    }) => {
      if (/^\s*UPDATE/.test(query)) {
        updates.push({ query, parameters })
        if (query.includes('service_secrets')) {
          rows.secrets = { aiEncryptionKey: String(parameters?.[1]), ...(rows.secrets ?? {}) }
          return { data: [{ service_secrets: rows.secrets }], error: undefined }
        }
        if (query.includes('SET services') && rows.project) {
          rows.project.services = JSON.parse(String(parameters?.[1]))
        }
        return { data: [], error: undefined }
      }
      if (query.includes('SELECT service_secrets')) {
        return { data: [{ service_secrets: rows.secrets }], error: undefined }
      }
      if (query.includes('_socket_metadata.projects')) {
        return { data: rows.project ? [rows.project] : [], error: undefined }
      }
      return { data: [], error: undefined }
    }) as unknown as typeof executeQuery)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  const post = (path: string) => calls.find((call) => call.method === 'POST' && call.path === path)

  it('shows each switch with what really runs', async () => {
    helper = (call) =>
      call.method === 'GET' && call.path.startsWith('/projects/')
        ? { body: helperStatus({ realtime: 'running', images: 'unhealthy', ai: 'off' }) }
        : undefined
    const result = await getSocketProjectServices('abcdefghij')
    expect(result.ownStack).toBe(true)
    expect(result.services.map((item) => [item.name, item.enabled, item.state])).toEqual([
      ['realtime', true, 'running'],
      ['images', true, 'unhealthy'],
      ['ai', false, 'off'],
    ])
  })

  it('lists the default project\'s services as always on, and refuses to switch them', async () => {
    rows.project = { ref: 'default', name: 'Default', status: 'ACTIVE_HEALTHY' }
    const result = await getSocketProjectServices('default')
    expect(result.ownStack).toBe(false)
    expect(result.services.every((item) => item.enabled && item.state === 'running')).toBe(true)
    await expect(setSocketProjectServices('default', { ai: false })).rejects.toThrow(
      'part of the server itself'
    )
    expect(calls.some((call) => call.method === 'POST')).toBe(false)
  })

  it('sends the helper the whole set of switches with this project\'s own secrets', async () => {
    await setSocketProjectServices('abcdefghij', { ai: true })
    const sent = post('/projects/abcdefghij/services')!.body
    expect(sent.services).toEqual({ realtime: true, images: true, ai: true })
    expect(sent.secrets).toEqual({
      jwtSecret: 'jwt-secret-of-the-project',
      anonKey: 'anon-key-of-the-project',
      serviceKey: 'service-key-of-the-project',
      dbPassword: 'db-password-of-the-project',
    })
    expect(sent.apiExternalUrl).toBe('https://api.example.com')
    expect(rows.project!.services).toEqual({ realtime: true, images: true, ai: true })
    // The gateway learns the new routes
    expect(post('/gateway')!.body.projects[0].services).toEqual({
      realtime: true,
      images: true,
      ai: true,
    })
  })

  it('makes the AI key once, saves it before the service starts, and keeps it from then on', async () => {
    await setSocketProjectServices('abcdefghij', { ai: true })
    const first = post('/projects/abcdefghij/services')!.body.serviceSecrets.aiEncryptionKey
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}=$/)
    expect(rows.secrets).toEqual({ aiEncryptionKey: first })

    calls = []
    await setSocketProjectServices('abcdefghij', { ai: false })
    await setSocketProjectServices('abcdefghij', { ai: true })
    const again = calls.filter((call) => call.path === '/projects/abcdefghij/services').at(-1)!
    expect(again.body.serviceSecrets.aiEncryptionKey).toBe(first)
  })

  it('saves nothing when the helper refuses', async () => {
    helper = (call) =>
      call.method === 'POST' && call.path.endsWith('/services')
        ? { status: 409, body: { error: 'This project is paused. Resume it, then switch its services.' } }
        : undefined
    await expect(setSocketProjectServices('abcdefghij', { images: false })).rejects.toThrow('paused')
    expect(updates.filter((update) => update.query.includes('SET services'))).toEqual([])
    expect(rows.project!.services).toEqual({ realtime: true, images: true, ai: false })
  })

  it('refuses a service that does not exist or that this server cannot run', async () => {
    await expect(setSocketProjectServices('abcdefghij', { shell: true })).rejects.toThrow(
      'no service named "shell"'
    )
    helper = (call) =>
      call.path === '/services'
        ? { body: { services: offered.map((item) => (item.name === 'ai' ? { ...item, available: false, missing: ['project-api'] } : item)) } }
        : undefined
    await expect(setSocketProjectServices('abcdefghij', { ai: true })).rejects.toThrow(
      'not available on this server'
    )
    expect(calls.some((call) => call.method === 'POST')).toBe(false)
  })

  it('tells a server with an older helper to update instead of failing', async () => {
    helper = (call) => (call.path === '/services' ? { status: 404, body: { error: 'Not found' } } : undefined)
    expect((await getSocketProjectServices('abcdefghij')).services).toEqual([])
    await expect(setSocketProjectServices('abcdefghij', { ai: true })).rejects.toThrow('Update Socket')
  })

  it('gives a project from before the switches the light services once, and never AI', async () => {
    rows.project = stackProject({ ref: 'oldproject', services: null })
    await syncProjectStacks()
    expect(post('/projects/oldproject/services')!.body.services).toEqual({
      realtime: true,
      images: true,
      ai: false,
    })
    expect(rows.project!.services).toEqual({ realtime: true, images: true, ai: false })

    calls = []
    await syncProjectStacks()
    expect(post('/projects/oldproject/services')).toBeUndefined()
  })

  it('leaves a paused project from before the switches alone until it runs', async () => {
    rows.project = stackProject({ ref: 'pausedone', services: null, status: 'INACTIVE' })
    helper = (call) =>
      call.method === 'GET' && call.path === '/projects/pausedone'
        ? { body: { containers: { db: { state: 'exited', health: null } }, job: null } }
        : undefined
    await syncProjectStacks()
    expect(post('/projects/pausedone/services')).toBeUndefined()
    expect(rows.project!.services).toBeNull()
  })
})

describe('what a project from before the switches gets by itself', () => {
  const offered = [
    { name: 'realtime', label: 'Realtime', description: '', memoryMb: 0, available: true, missing: [] },
    { name: 'images', label: 'Image resizing', description: '', memoryMb: 20, available: true, missing: [] },
    { name: 'ai', label: 'AI', description: '', memoryMb: 1000, available: true, missing: [] },
  ]

  it('switches the light services on while the server has clear room', async () => {
    const { adoptionPlan } = await import('./metadata')
    expect(adoptionPlan(offered, 4000)).toEqual({
      services: { realtime: true, images: true, ai: false },
      notes: {},
      takenMb: 20,
    })
  })

  it('leaves a service that needs a container off on a server short of memory, and says why', async () => {
    const { adoptionPlan, ADOPT_ROOM_MB } = await import('./metadata')
    expect(adoptionPlan(offered, ADOPT_ROOM_MB + 19)).toEqual({
      services: { realtime: true, images: false, ai: false },
      notes: { images: 'low_memory' },
      takenMb: 0,
    })
  })

  it('never switches on a service the server does not have', async () => {
    const { adoptionPlan } = await import('./metadata')
    const plan = adoptionPlan([{ ...offered[1], available: false, missing: ['imgproxy'] }], 4000)
    expect(plan.services).toEqual({ images: false })
    expect(plan.notes).toEqual({})
  })
})
