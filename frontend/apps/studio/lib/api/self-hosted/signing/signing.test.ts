import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getSigningView, newestKeys, startSigningStep, syncSigningKeys } from '.'
import { acceptedKeys, type Signing, signToken } from './state'
import {
  forgetSigningForTests,
  keepSigning,
  readSigning,
  sealSigning,
  storedSigning,
} from './store'
import { getProjectStack, getSocketProjectByRef } from '../metadata'
import { defaultStack, runWithDefaultStack, runWithProjectStack } from '../project-stack'

const services = vi.hoisted(() => ({
  applyKeys: vi.fn(),
  keysProblem: vi.fn(),
  keepKeys: vi.fn(),
}))
vi.mock('./services', () => services)
const usage = vi.hoisted(() => ({
  noteOldKeyUse: vi.fn(),
  readOldKeyUse: vi.fn(async () => ({ anon: null, service: null, user: null })),
  sqlWithKey: vi.fn(async () => [] as string[]),
}))
vi.mock('./usage', () => usage)
const link = vi.hoisted(() => ({ ensureLinkKey: vi.fn(), getLinkKey: vi.fn() }))
vi.mock('../storage-config', () => link)
vi.mock('../service-config', () => ({ serviceConfigAvailable: () => true }))
vi.mock('../metadata', () => ({
  forgetProjectStack: vi.fn(),
  getProjectStack: vi.fn(),
  getSocketProjectByRef: vi.fn(),
  isProjectStackPaused: () => false,
  ProjectRemovedError: class extends Error {},
}))
vi.mock('../server-keys', async (original) => ({
  ...(await original<typeof import('../server-keys')>()),
  ensureServerKeys: vi.fn(),
  recordsAreProtected: () => true,
}))
const database = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../project-settings', () => ({
  SettingsError: class extends Error {},
  listProjectSettings: async () =>
    database.has('signing') ? [{ ref: 'default', value: database.get('signing') }] : [],
  getProjectSetting: async (_: string, key: string) => database.get(key),
  setProjectSetting: async (_: string, key: string, value: unknown) => database.set(key, value),
}))

const FIRST = 'the-first-secret-of-the-server-0123456'
const service = signToken({ role: 'service_role' }, FIRST)
let folder: string

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'signing-steps-'))
  vi.stubEnv('SOCKET_BACKUP_DIR', folder)
  vi.stubEnv('SOCKET_PROJECT_KEYS_DIR', folder)
  vi.stubEnv('AUTH_JWT_SECRET', FIRST)
  vi.stubEnv('SUPABASE_ANON_KEY', signToken({ role: 'anon' }, FIRST))
  vi.stubEnv('SUPABASE_SERVICE_KEY', service)
  fs.writeFileSync(
    path.join(folder, 'server-keys.json'),
    JSON.stringify({
      version: 1,
      keys: [{ id: '0123456789ab', key: Buffer.alloc(32, 7).toString('base64url') }],
    })
  )
  database.clear()
  services.applyKeys.mockReset().mockResolvedValue(undefined)
  services.keysProblem.mockReset().mockResolvedValue(null)
  services.keepKeys.mockReset().mockResolvedValue(false)
  link.getLinkKey.mockResolvedValue({ available: true, createdAt: null })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  forgetSigningForTests()
})

const here = runWithDefaultStack
const view = () => here(() => getSigningView())
const settle = () => vi.waitFor(async () => expect((await view()).busy).toBeNull())
async function step(action: Parameters<typeof startSigningStep>[0]) {
  await here(() => startSigningStep(action))
  await settle()
}

describe('replacing the secret', () => {
  it('starts from the one the project was made with', async () => {
    expect(await view()).toMatchObject({
      available: true,
      step: 'first',
      canUndo: false,
      keys: [{ use: 'signs', createdAt: null }],
    })
    expect(here(() => newestKeys())).toMatchObject({ secret: FIRST, serviceKey: service })
  })

  it('goes one step at a time and tells which key ends', async () => {
    await step('prepare')
    expect(link.ensureLinkKey).toHaveBeenCalled()
    expect((await view()).step).toBe('prepared')
    expect(readSigning('default')!.current.secret).toBe(FIRST)
    // The keys to put into apps are the ones that come
    const coming = here(() => newestKeys())
    expect(coming.secret).not.toBe(FIRST)

    await step('switch')
    expect(readSigning('default')!.current.secret).toBe(coming.secret)
    expect(services.keysProblem).toHaveBeenLastCalledWith(expect.anything(), undefined)

    await step('retire')
    const [signing, ended] = services.keysProblem.mock.lastCall as [Signing, { secret: string }]
    expect(acceptedKeys(signing).map((key) => key.secret)).toEqual([coming.secret])
    expect(ended.secret).toBe(FIRST)
    expect(storedSigning('default')!.applied).toBe(true)
    expect(await view()).toMatchObject({ step: 'settled', canUndo: true, error: null })
  })

  it('takes a step back everywhere when a service does not follow', async () => {
    await step('prepare')
    services.keysProblem.mockResolvedValueOnce('Storage does not take the key.')
    await step('switch')
    expect(await view()).toMatchObject({
      step: 'prepared',
      error: 'Storage does not take the key.',
    })
    const last = services.applyKeys.mock.lastCall![0] as Signing
    expect(last.current.secret).toBe(FIRST)
    // The next step clears what went wrong
    await step('switch')
    expect(await view()).toMatchObject({ step: 'switched', error: null })
  })

  it('leaves the way back to the scheduler when that does not work either', async () => {
    services.applyKeys.mockRejectedValue(new Error('no answer'))
    await step('prepare')
    expect(await view()).toMatchObject({ step: 'settled', error: 'no answer', canUndo: false })
    expect(storedSigning('default')!.applied).toBeUndefined()

    services.applyKeys.mockReset().mockResolvedValue(undefined)
    await syncSigningKeys()
    expect((services.applyKeys.mock.lastCall![0] as Signing).current.secret).toBe(FIRST)
    expect(storedSigning('default')!.applied).toBe(true)
  })

  it('refuses a second step while one runs, and one out of turn', async () => {
    let done = () => {}
    services.applyKeys.mockImplementation(() => new Promise<void>((resolve) => (done = resolve)))
    const first = await here(() => startSigningStep('prepare'))
    expect(first.busy).toBe('prepare')
    await expect(here(() => startSigningStep('prepare'))).rejects.toThrow(/being changed/)
    await vi.waitFor(() => expect(services.applyKeys).toHaveBeenCalled())
    done()
    await settle()
    services.applyKeys.mockResolvedValue(undefined)
    await expect(here(() => startSigningStep('retire'))).rejects.toThrow(/does not sign/)
  })

  it('does all of it at once from any step', async () => {
    for (const before of [[], ['prepare'], ['prepare', 'switch']] as const) {
      forgetSigningForTests()
      fs.rmSync(path.join(folder, 'signing.json'), { force: true })
      for (const action of before) await step(action)
      await step('replace')
      const signing = readSigning('default')!
      expect(signing).toMatchObject({ step: 'settled', retired: { secret: FIRST } })
      expect(signing.current.secret).not.toBe(FIRST)
    }
  })
})

describe('a restored backup', () => {
  it('leaves the first project alone for a project that is in no list any more', async () => {
    await step('prepare')
    const gone = readSigning('default')!
    keepSigning('gone', { ...sealSigning('gone', gone), applied: true })
    vi.mocked(getProjectStack).mockResolvedValue(defaultStack())
    services.applyKeys.mockClear()
    services.keepKeys.mockClear()
    await syncSigningKeys()
    // Once for the first project, and not with the other one's keys
    expect(services.keepKeys).toHaveBeenCalledTimes(1)
    keepSigning('gone', sealSigning('gone', gone))
    await syncSigningKeys()
    expect(services.applyKeys).not.toHaveBeenCalled()
    expect(readSigning('gone')).toEqual(gone)
  })

  it('does not bring a secret back that has ended', async () => {
    await step('prepare')
    const old = database.get('signing')
    await step('switch')
    await step('retire')
    const now = readSigning('default')!

    database.set('signing', old)
    await syncSigningKeys()
    expect(readSigning('default')).toEqual(now)
    expect(database.get('signing')).toMatchObject({ sealed: storedSigning('default')!.sealed })
  })

  it('does not bring it back with another date written next to it either', async () => {
    await step('prepare')
    const old = database.get('signing') as object
    await step('replace')
    const now = readSigning('default')!
    database.set('signing', { ...old, changedAt: '2099-01-01T00:00:00.000Z' })
    await syncSigningKeys()
    expect(readSigning('default')).toEqual(now)
  })

  it('brings its keys to a server that has none, and puts them to work', async () => {
    await step('prepare')
    await step('switch')
    const signing = readSigning('default')!
    fs.rmSync(path.join(folder, 'signing.json'))
    forgetSigningForTests()
    services.applyKeys.mockClear()

    await syncSigningKeys()
    expect(readSigning('default')).toEqual(signing)
    expect(services.applyKeys).toHaveBeenCalledWith(signing)
  })
})

describe('the check every minute', () => {
  it('costs nothing while no secret was replaced', async () => {
    await syncSigningKeys()
    expect(services.applyKeys).not.toHaveBeenCalled()
    expect(services.keepKeys).not.toHaveBeenCalled()
  })

  it('puts back what a restart lost, and notes who uses the old keys', async () => {
    await step('prepare')
    await syncSigningKeys()
    expect(services.keepKeys).toHaveBeenCalledOnce()
    expect(usage.noteOldKeyUse).not.toHaveBeenCalled()
    await step('switch')
    await syncSigningKeys()
    expect(usage.noteOldKeyUse).toHaveBeenCalledOnce()
  })

  it('erases a key that ended after 7 days', async () => {
    await step('prepare')
    await step('replace')
    const signing = readSigning('default')!
    const longAgo = { ...signing, retired: { ...signing.retired!, retiredAt: '2020-01-01' } }
    const { sealed, changedAt } = sealSigning('default', longAgo)
    fs.writeFileSync(
      path.join(folder, 'signing.json'),
      JSON.stringify({ version: 1, projects: { default: { sealed, changedAt, applied: true } } })
    )
    services.applyKeys.mockClear()
    await syncSigningKeys()
    expect(readSigning('default')).not.toHaveProperty('retired')
    expect(database.get('signing')).toMatchObject({ sealed: storedSigning('default')!.sealed })
    expect(services.applyKeys).not.toHaveBeenCalled()
  })
})

describe('a project on a joined server', () => {
  const joinedStack = () => ({
    ...defaultStack(),
    ref: 'farproj',
    publicId: 'farproj',
    kind: 'stack' as const,
    serverId: 'srv_a468a664d365',
  })
  const farProject = {
    ref: 'farproj',
    slug: 'farproj',
    stack_kind: 'stack',
    db_password: 'db-password',
    jwt_secret: FIRST,
    anon_key: signToken({ role: 'anon' }, FIRST),
    service_role_key: service,
    services: {},
    server_id: 'srv_a468a664d365',
  }

  it('does not let its signing keys be changed yet, and says why', async () => {
    vi.mocked(getSocketProjectByRef).mockResolvedValue(farProject as never)
    const seen = await runWithProjectStack(joinedStack(), () => getSigningView())
    expect(seen.available).toBe(false)
    expect(seen.reason).toMatch(/joined server/)
    await expect(
      runWithProjectStack(joinedStack(), () => startSigningStep('prepare'))
    ).rejects.toThrow(/joined server/)
  })
})
