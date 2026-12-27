import { beforeEach, describe, expect, it, vi } from 'vitest'

import { failAbandonedCopies, getProjectCopy, startProjectCopy } from './project-copy'

const calls = vi.hoisted(() => [] as string[])
const step = vi.hoisted(
  () =>
    <T>(name: string, result: T) =>
      vi.fn(async (..._args: any[]): Promise<T> => {
        calls.push(name)
        return result
      })
)

const executeQuery = vi.hoisted(() => vi.fn())
vi.mock('./query', () => ({ executeQuery }))
const metadata = vi.hoisted(() => ({
  ensureMetadataSchema: vi.fn(async () => {}),
  getSocketProjectByRef: vi.fn(),
  getProjectStack: vi.fn(async (ref: string) => ({
    ref,
    kind: ref === 'default' ? ref : 'stack',
  })),
  publicProjectId: (project: { ref: string; slug?: string }) => project.slug || project.ref,
  createSocketProject: step('create', {
    ref: 'newproject',
    slug: 'shop-copy',
    name: 'Shop copy',
  }),
  waitForProjectStack: step('wait', undefined),
  discardUnfinishedProject: step('delete project', true),
  copyServiceSecrets: step('service secrets', undefined),
  setSocketProjectServices: step('services', undefined),
}))
vi.mock('./metadata', () => metadata)
const backups = vi.hoisted(() => ({
  getBackupStatus: vi.fn(async (): Promise<any> => ({ enabled: true, running: false, job: null })),
  createBackup: step('backup', { name: 'socket-20261226T120000Z-manual.dump' }),
  copyBackupInto: step('fill', undefined),
  deleteBackup: step('delete backup', undefined),
  postgresMajorOf: vi.fn(async () => 15),
}))
vi.mock('./backups', () => ({
  ...backups,
  whenFree: (start: () => unknown) => start(),
}))
vi.mock('./auth-config', () => ({ copyAuthConfig: step('auth', true) }))
vi.mock('./branching/branches', () => ({
  foreignSchemas: async () => ['project_old', 'ai'],
}))
const functions = vi.hoisted(() => ({
  copyFunctions: step('functions', undefined),
}))
vi.mock('./functions/store', () => functions)
const place = vi.hoisted(() => ({
  getStorageLocation: vi.fn(async (): Promise<any> => ({ available: false })),
}))
vi.mock('./storage-place', () => place)
vi.mock('./project-settings', () => ({
  getProjectSetting: async () => ({ max_rows: 5 }),
  setProjectSetting: step('settings', undefined),
}))

const keys = {
  db_password: 'x',
  jwt_secret: 'x',
  anon_key: 'x',
  service_role_key: 'x',
}
const shop = {
  ref: 'abcdefghij',
  slug: 'shop',
  name: 'Shop',
  organization_id: 7,
  status: 'ACTIVE_HEALTHY',
  stack_kind: 'stack',
  services: { realtime: true, ai: true },
  ...keys,
}
const copied = {
  ...shop,
  ref: 'newproject',
  slug: 'shop-copy',
  services: { realtime: true },
}

let row: Record<string, any> | undefined
let changes: Record<string, any>[]
beforeEach(() => {
  vi.clearAllMocks()
  calls.length = 0
  row = undefined
  changes = []
  backups.getBackupStatus.mockResolvedValue({
    enabled: true,
    running: false,
    job: null,
  })
  metadata.getSocketProjectByRef.mockImplementation(
    async (ref: string) =>
      ({
        abcdefghij: shop,
        newproject: copied,
        default: { ...shop, ref: 'default', stack_kind: null },
      })[ref] ?? null
  )
  executeQuery.mockImplementation(async ({ query, parameters = [] }: any) => {
    if (/INSERT INTO _socket_metadata.project_copies/.test(query)) {
      const [id, source_ref, target_ref, name] = parameters
      row = {
        id,
        source_ref,
        target_ref,
        name,
        state: 'running',
        step: 'project',
      }
    } else if (/UPDATE _socket_metadata.project_copies/.test(query)) {
      const [, nextStep, state, error, notes] = parameters
      if (nextStep || state) changes.push({ step: nextStep, state, error })
      row = {
        ...row,
        ...(nextStep && { step: nextStep }),
        ...(state && { state }),
        ...(error && { error }),
        ...(notes && { notes: JSON.parse(notes) }),
      }
    } else if (/FROM _socket_metadata.project_copies/.test(query)) {
      return { data: row ? [row] : [] }
    }
    return { data: [] }
  })
})
const ended = () => vi.waitFor(() => expect(row?.state).not.toBe('running'))

describe('copying a project', () => {
  it('fills a new project with the data of this one and removes what it used for that', async () => {
    const started = await startProjectCopy({
      ref: shop.ref,
      name: ' Shop copy ',
    })
    expect(started).toMatchObject({
      state: 'running',
      targetId: 'shop-copy',
      step: 'project',
    })
    await ended()
    await vi.waitFor(() => expect(calls).toContain('delete backup'))
    expect(calls).toEqual([
      'create',
      'wait',
      'backup',
      'auth',
      'fill',
      'settings', // Data API
      'settings', // upload size
      'settings', // Realtime limits
      'functions',
      'service secrets',
      'services',
      'delete backup',
    ])
    expect(metadata.createSocketProject).toHaveBeenCalledWith({
      name: 'Shop copy',
      organizationId: 7,
      // The version of the project it is made of, not the newest one
      postgres: 15,
    })
    expect(backups.createBackup).toHaveBeenCalledWith('manual', {
      offsite: false,
    })
    // A project of its own has nothing of the server in its database
    expect(backups.copyBackupInto.mock.calls[0].at(-1)).toEqual([])
    // Only what differs is switched
    expect(metadata.setSocketProjectServices).toHaveBeenCalledWith('newproject', { ai: true })
    expect(functions.copyFunctions).toHaveBeenCalledWith(shop.ref, 'newproject')
    expect(await getProjectCopy(shop.ref)).toMatchObject({
      state: 'done',
      notes: [],
    })
    // Without them the copied AI tables could not be read
    expect(metadata.copyServiceSecrets).toHaveBeenCalledWith(shop.ref, 'newproject')
  })

  it('leaves the lists of the server out of a copy of the default project', async () => {
    await startProjectCopy({
      ref: 'default',
      name: 'Trial',
      organizationSlug: 'acme',
    })
    await ended()
    expect(backups.copyBackupInto.mock.calls[0].at(-1)).toEqual(['project_old', 'ai'])
    expect(metadata.createSocketProject).toHaveBeenCalledWith({
      name: 'Trial',
      organizationSlug: 'acme',
      postgres: 15,
    })
    expect(metadata.setSocketProjectServices).not.toHaveBeenCalled()
  })

  it('leaves no half-filled project when the data could not be copied', async () => {
    backups.copyBackupInto.mockRejectedValueOnce(new Error('Not enough disk space'))
    await startProjectCopy({ ref: shop.ref, name: 'Shop copy' })
    await ended()
    expect(metadata.discardUnfinishedProject).toHaveBeenCalledWith('newproject')
    await vi.waitFor(() => expect(calls).toContain('delete backup'))
    expect(await getProjectCopy(shop.ref)).toMatchObject({
      state: 'failed',
      error: 'Not enough disk space',
    })
  })

  it('keeps a filled project and says what is missing in it', async () => {
    metadata.setSocketProjectServices.mockRejectedValueOnce(new Error('No memory for AI.'))
    await startProjectCopy({ ref: shop.ref, name: 'Shop copy' })
    await ended()
    expect(metadata.discardUnfinishedProject).not.toHaveBeenCalled()
    expect(await getProjectCopy(shop.ref)).toMatchObject({
      state: 'done',
      notes: ['Not every service could be switched on in the copy. No memory for AI.'],
    })
  })

  it('refuses what cannot be copied before anything is made', async () => {
    const refuses = async (change: object, words: string) => {
      metadata.getSocketProjectByRef.mockResolvedValueOnce({
        ...shop,
        ...change,
      })
      await expect(startProjectCopy({ ref: shop.ref, name: 'x' })).rejects.toThrow(words)
    }
    await refuses({ branch_of: 'other' }, 'branch')
    await refuses({ stack_kind: null }, 'older kind')
    await refuses({ status: 'INACTIVE' }, 'paused')
    await refuses({ status: 'COMING_UP' }, 'not running yet')
    backups.getBackupStatus.mockResolvedValueOnce({
      enabled: true,
      running: true,
      job: { type: 'restore', state: 'running' },
    })
    await refuses({}, 'A restore of this project')
    backups.getBackupStatus.mockResolvedValueOnce({
      enabled: false,
      running: false,
    })
    await refuses({}, 'not set up')
    await expect(startProjectCopy({ ref: shop.ref, name: '  ' })).rejects.toThrow('needs a name')
    await expect(startProjectCopy({ ref: 'nowhere', name: 'x' })).rejects.toThrow('does not exist')
    expect(metadata.createSocketProject).not.toHaveBeenCalled()
  })

  it('waits for a backup that is running instead of refusing', async () => {
    backups.getBackupStatus.mockResolvedValueOnce({
      enabled: true,
      running: true,
      job: { type: 'backup', state: 'running' },
    })
    await startProjectCopy({ ref: shop.ref, name: 'Shop copy' })
    await ended()
    expect(await getProjectCopy(shop.ref)).toMatchObject({ state: 'done' })
  })

  it('does not copy the default project without its files', async () => {
    const copy = () => startProjectCopy({ ref: 'default', name: 'Trial' })
    place.getStorageLocation.mockResolvedValueOnce({
      available: true,
      job: {},
      s3: {},
    })
    await expect(copy()).rejects.toThrow('in an S3 bucket')
    place.getStorageLocation.mockResolvedValueOnce({
      available: true,
      job: { state: 'running' },
      s3: null,
    })
    await expect(copy()).rejects.toThrow('are being moved')
    expect(metadata.createSocketProject).not.toHaveBeenCalled()
  })

  it('makes one copy of a project at a time', async () => {
    let go = () => {}
    metadata.waitForProjectStack.mockImplementationOnce(
      () => new Promise((resolve) => (go = () => resolve(undefined)))
    )
    await startProjectCopy({ ref: shop.ref, name: 'One' })
    await expect(startProjectCopy({ ref: shop.ref, name: 'Two' })).rejects.toThrow('already')
    go()
    await ended()
  })

  it('says so when Socket was restarted in the middle', async () => {
    row = {
      id: 'x',
      source_ref: 'otherproject',
      target_ref: 'newproject',
      name: 'Trial',
      state: 'running',
      step: 'data',
    }
    await failAbandonedCopies()
    expect(row).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('restarted'),
    })
  })
})
