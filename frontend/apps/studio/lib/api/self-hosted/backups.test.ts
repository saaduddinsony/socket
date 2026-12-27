import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BackupUnavailableError,
  copyBackupInto,
  createBackup,
  deleteBackup,
  disablePitr,
  dropSafetyCopy,
  dropSafetyCopyIfDue,
  enablePitr,
  getBackupPath,
  getBackupStatus,
  getOffsiteStatus,
  getOtherServerKeys,
  listBackups,
  parseBackupName,
  projectBackupDir,
  removeProjectBackups,
  resetBackupsForTests,
  restoreBackup,
  restoreToMoment,
  restoreToNewProject,
  revealBackupKey,
  runBackupIfDue,
  runPitrTickIfDue,
  saveOffsite,
  toBackupName,
  undoRestore,
} from './backups'
import { defaultStack, runWithProjectStack, type ProjectStack } from './project-stack'
import { executeQuery } from './query'
// @ts-expect-error The helper is plain JavaScript and has no types
import * as crypto from '@/provisioner/backup/crypto.mjs'
// @ts-expect-error The helper is plain JavaScript and has no types
import * as helper from '@/provisioner/backup/lib.mjs'

vi.mock('./query', () => ({ executeQuery: vi.fn(async () => ({ data: [], error: null })) }))

const callProvisioner = vi.fn()
vi.mock('./project-stack', async (original) => ({
  ...(await original<typeof import('./project-stack')>()),
  callProvisioner: (...args: unknown[]) => callProvisioner(...args),
  provisionerConfigured: () => true,
}))

const now = new Date('2026-12-26T12:00:00.000Z')
const nameOf = (hoursAgo: number, kind: 'scheduled' | 'manual' = 'manual') =>
  toBackupName(new Date(now.getTime() - hoursAgo * 60 * 60 * 1000), kind)

let base: string
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'socket-backups-'))
  vi.stubEnv('SOCKET_BACKUP_DIR', base)
  callProvisioner.mockReset()
  resetBackupsForTests()
  // The worker has ended by the time anyone asks
  callProvisioner.mockImplementation(async (method: string) =>
    method === 'GET' ? { running: false, exitCode: 0 } : { started: true }
  )
  vi.mocked(executeQuery).mockClear()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  await rm(base, { recursive: true, force: true })
})

const put = (file: string, value: unknown, dir = base) =>
  writeFile(path.join(dir, file), typeof value === 'string' ? value : JSON.stringify(value))
const jobsStarted = () =>
  callProvisioner.mock.calls.filter(([method]) => method === 'POST').map(([, , body]) => body)

describe('backup names', () => {
  it('can be read back', () => {
    const name = toBackupName(now, 'manual')
    expect(name).toBe('socket-20261226T120000Z-manual.dump')
    expect(parseBackupName(name)).toEqual({ kind: 'manual', createdAt: now.toISOString() })
  })

  it.each(['../../etc/passwd', 'socket-20261226T120000Z-manual.dump.partial', 'other.dump'])(
    'refuses %s',
    (name) => {
      expect(parseBackupName(name)).toBeNull()
    }
  )

  it('follow the same rule as the worker that writes them', () => {
    for (const name of [toBackupName(now, 'scheduled'), 'socket-x.dump', '../a.dump']) {
      expect(parseBackupName(name)).toEqual(helper.parseBackupName(name))
    }
    expect(toBackupName(now, 'manual')).toBe(helper.toBackupName(now, 'manual'))
  })
})

describe('the list of backups', () => {
  it('says what each backup holds and where it is kept', async () => {
    const [newest, old, remoteOnly] = [nameOf(1), nameOf(30), nameOf(60)]
    await put(newest, 'dump of today')
    await put(newest.replace('.dump', '.json'), {
      files: { included: true, count: 3, bytes: 300 },
      database: { postgres: 17 },
      offsite: { state: 'failed', error: 'The storage answered 403' },
    })
    // Made by a version that knew the database only
    await put(old, 'old')
    await put('offsite-index.json', {
      backups: [
        { name: old, sizeBytes: 10 },
        { name: remoteOnly, sizeBytes: 99 },
        { name: '../../not-a-backup', sizeBytes: 1 },
      ],
    })

    expect(await listBackups()).toEqual([
      {
        name: newest,
        kind: 'manual',
        createdAt: '2026-12-26T11:00:00.000Z',
        sizeBytes: 13,
        local: true,
        offsite: false,
        offsiteError: 'The storage answered 403',
        files: { count: 3, bytes: 300 },
        postgres: 17,
        filesOutside: false,
      },
      // Backups that do not say which version they are from are from before there was a choice
      expect.objectContaining({
        name: old,
        local: true,
        offsite: true,
        files: null,
        postgres: 15,
      }),
      expect.objectContaining({ name: remoteOnly, local: false, offsite: true, sizeBytes: 0 }),
    ])
  })

  it('serves only backups that are on this server', async () => {
    await put(nameOf(1), 'x')
    await put('offsite-index.json', { backups: [{ name: nameOf(5), sizeBytes: 1 }] })
    expect(await getBackupPath(nameOf(1))).toBe(path.join(base, nameOf(1)))
    expect(await getBackupPath(nameOf(5))).toBeNull()
    expect(await getBackupPath('offsite.json')).toBeNull()
    expect(await getBackupPath('../offsite.json')).toBeNull()
  })
})

describe('what a running job shows', () => {
  const job = (fields: object) => ({
    id: 'a1',
    type: 'backup',
    state: 'running',
    backup: nameOf(0),
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    steps: [
      { key: 'database', label: 'Database', state: 'running', done: 3, total: 9, unit: 'tables' },
    ],
    ...fields,
  })

  it('passes on the steps the worker wrote', async () => {
    await put('job.json', job({}))
    const status = await getBackupStatus()
    expect(status.running).toBe(true)
    expect(status.job?.steps[0]).toMatchObject({ done: 3, total: 9, unit: 'tables' })
  })

  it('stops showing a job as running once its worker went silent', async () => {
    await put('job.json', job({ updatedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString() }))
    const status = await getBackupStatus()
    expect(status.running).toBe(false)
    expect(status.job).toMatchObject({ state: 'failed', error: expect.stringMatching(/stopped/) })
  })

  it('uses the same patience as the worker', () => {
    const silentFor = (seconds: number) => ({
      state: 'running',
      startedAt: now.toISOString(),
      updatedAt: new Date(now.getTime() - seconds * 1000).toISOString(),
    })
    expect(helper.jobIsAlive(silentFor(89), now)).toBe(true)
    expect(helper.jobIsAlive(silentFor(91), now)).toBe(false)
  })

  it('refuses a second job for the same project', async () => {
    await put('job.json', job({}))
    await expect(restoreBackup(nameOf(0))).rejects.toThrow(BackupUnavailableError)
    await expect(undoRestore()).rejects.toThrow(/already running/)
    expect(jobsStarted()).toEqual([])
  })
})

describe('starting work', () => {
  it('asks the helper for a backup of this project', async () => {
    await runBackupIfDue(now)
    expect(jobsStarted()).toEqual([{ type: 'backup', kind: 'scheduled', ref: 'default' }])
  })

  it('makes no scheduled backup while the newest one is fresh, or when they are off', async () => {
    await put(toBackupName(new Date(Date.now() - 60 * 60 * 1000), 'manual'), 'x')
    await runBackupIfDue()
    vi.stubEnv('SOCKET_BACKUP_INTERVAL_HOURS', '0')
    await rm(path.join(base, (await listBackups())[0].name))
    await runBackupIfDue()
    expect(jobsStarted()).toEqual([])
  })

  it('does not count a backup that is only off the server as made', async () => {
    await put('offsite-index.json', {
      backups: [
        { name: toBackupName(new Date(Date.now() - 60 * 1000), 'scheduled'), sizeBytes: 1 },
      ],
    })
    await runBackupIfDue()
    expect(jobsStarted()).toHaveLength(1)
  })

  it('returns the backup the worker made, for the updater', async () => {
    const name = toBackupName(new Date(), 'manual')
    callProvisioner.mockImplementation(async (method: string) => {
      if (method === 'POST') {
        await put(name, 'dump')
        await put('job.json', {
          type: 'backup',
          state: 'done',
          backup: name,
          startedAt: new Date().toISOString(),
          steps: [],
        })
      }
      return { running: false, exitCode: 0 }
    })
    expect(await createBackup('manual')).toMatchObject({ name, local: true })
  })

  it('fails with the worker\u2019s reason when no backup was made', async () => {
    callProvisioner.mockImplementation(async (method: string) =>
      method === 'GET'
        ? { running: false, exitCode: 1, error: 'Not enough disk space for a backup' }
        : {}
    )
    await expect(createBackup('manual')).rejects.toThrow(/disk space/)
  })

  it('restores from this server when the backup is here, and from the storage when not', async () => {
    await put(nameOf(1), 'x')
    await put('offsite-index.json', { backups: [{ name: nameOf(9), sizeBytes: 1 }] })
    await restoreBackup(nameOf(1))
    // The first job is seen as starting for a moment
    await expect(restoreBackup(nameOf(9))).rejects.toThrow(/already running/)
    resetBackupsForTests()
    await restoreBackup(nameOf(9))
    expect(jobsStarted()).toEqual([
      { type: 'restore', backup: nameOf(1), source: 'local', ref: 'default' },
      { type: 'restore', backup: nameOf(9), source: 'offsite', ref: 'default' },
    ])
  })

  it('refuses to restore or delete a backup that is not listed', async () => {
    await expect(restoreBackup(nameOf(1))).rejects.toThrow(/not found/)
    await expect(deleteBackup(nameOf(1))).rejects.toThrow(/not found/)
    await expect(deleteBackup('../job.json')).rejects.toThrow(/not the name/)
    expect(jobsStarted()).toEqual([])
  })

  it('restores into a new project once that project runs', async () => {
    await put(nameOf(1), 'x')
    const created: unknown[] = []
    await restoreToNewProject(nameOf(1), 'Copy', async (name, postgres) => {
      created.push([name, postgres])
      expect((await getBackupStatus()).newProject).toMatchObject({
        name: 'Copy',
        state: 'creating',
      })
      return { ref: 'newprojectref' }
    })
    await vi.waitFor(async () =>
      expect((await getBackupStatus()).newProject).toMatchObject({
        ref: 'newprojectref',
        state: 'done',
      })
    )
    // On the version the backup is from: a newer project could read it, an older one not
    expect(created).toEqual([['Copy', 15]])
    expect(jobsStarted()).toEqual([
      {
        type: 'restore',
        ref: 'newprojectref',
        fromRef: 'default',
        backup: nameOf(1),
        source: 'local',
      },
    ])
  })

  it('waits for the first backup of a new project before it is filled', async () => {
    await put(nameOf(1), 'x')
    let refused = 0
    callProvisioner.mockImplementation(async (method: string) => {
      if (method === 'POST' && refused++ === 0)
        throw new Error('A backup or restore of this project is already running.')
      return { running: false, exitCode: 0 }
    })
    await copyBackupInto('newprojectref', nameOf(1), [])
    expect(jobsStarted()).toHaveLength(2)
    callProvisioner.mockRejectedValueOnce(new Error('No such project'))
    await expect(copyBackupInto('newprojectref', nameOf(1), [])).rejects.toThrow('No such project')
  })

  it('shows why a restore into a new project failed', async () => {
    await put(nameOf(1), 'x')
    await runWithProjectStack(
      { ...defaultStack(), ref: 'sourceproject', kind: 'stack' },
      async () => {
        await mkdir(path.join(base, 'projects', 'sourceproject'), { recursive: true })
        await put(nameOf(2), 'x', path.join(base, 'projects', 'sourceproject'))
        await restoreToNewProject(nameOf(2), 'Copy', async () => {
          throw new Error('This server is set to hold at most 5 projects')
        })
        await vi.waitFor(async () =>
          expect((await getBackupStatus()).newProject).toMatchObject({
            state: 'failed',
            error: expect.stringMatching(/at most 5/),
          })
        )
      }
    )
  })
})

describe('the data kept from before a restore', () => {
  const record = (fields: object = {}) => ({
    at: '2026-12-26T10:00:00.000Z',
    backup: nameOf(48),
    database: 'postgres',
    before: 'postgres_before_20261226_100000',
    state: 'restored',
    undoUntil: '2026-12-29T10:00:00.000Z',
    otherServer: null,
    ...fields,
  })

  it('can be switched back to while it is kept', async () => {
    await put('restore.json', record())
    expect((await getBackupStatus()).restore).toMatchObject({ state: 'restored', canUndo: true })
    await undoRestore()
    expect(jobsStarted()).toEqual([{ type: 'undo', ref: 'default' }])
    resetBackupsForTests()
  })

  it('is removed after its days, and not before', async () => {
    await put('restore.json', record())
    await dropSafetyCopyIfDue(new Date('2026-12-29T09:59:00.000Z'))
    expect(executeQuery).not.toHaveBeenCalled()

    await dropSafetyCopyIfDue(new Date('2026-12-29T10:01:00.000Z'))
    expect(vi.mocked(executeQuery).mock.calls[0][0].query).toBe(
      'drop database if exists "postgres_before_20261226_100000" with (force)'
    )
    expect((await getBackupStatus()).restore).toMatchObject({ state: 'kept', canUndo: false })
    resetBackupsForTests()
    await expect(undoRestore()).rejects.toThrow(/no restore to undo/)
  })

  it('is never removed while a restore or undo runs', async () => {
    await put('restore.json', record())
    await put('job.json', {
      type: 'undo',
      state: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      steps: [],
    })
    await dropSafetyCopyIfDue(new Date('2027-01-01T00:00:00.000Z'))
    expect(executeQuery).not.toHaveBeenCalled()
  })

  it('never drops the database in use or a name it did not make', async () => {
    for (const before of ['postgres', 'x"; drop database postgres; --', '']) {
      await put('restore.json', record({ before }))
      expect(await dropSafetyCopy()).toBe(false)
    }
    expect(executeQuery).not.toHaveBeenCalled()
  })

  it('gives the old server\u2019s keys only after a restore from another server', async () => {
    await put('restore.json', record())
    expect(await getOtherServerKeys()).toBeNull()
    const keys = { jwtSecret: 'old-jwt', anonKey: 'old-anon', serviceKey: 'old-service' }
    await put('restore.json', record({ otherServer: { keysDiffer: true, ...keys } }))
    expect(await getOtherServerKeys()).toEqual(keys)
    // The status every page load reads carries no key
    expect(JSON.stringify(await getBackupStatus())).not.toContain('old-jwt')
  })
})

describe('the off-server storage', () => {
  const input = {
    endpoint: 'https://s3.example.com',
    bucket: 'backups',
    accessKeyId: 'AKIA',
    secretAccessKey: 'very-secret',
  }

  it('is off until it was set up', async () => {
    expect(await getOffsiteStatus()).toMatchObject({
      configured: false,
      enabled: false,
      keyId: null,
    })
  })

  it('is turned on after the worker tested it, with a new key that is shown once', async () => {
    const { newKey } = await saveOffsite(input)
    expect(newKey).toMatch(/^sbk1_/)
    expect(() => crypto.parseBackupKey(newKey)).not.toThrow()
    expect(jobsStarted().map((job) => job.type)).toEqual(['offsite-test', 'offsite-list'])

    const status = await getOffsiteStatus()
    expect(status).toMatchObject({ configured: true, enabled: true, bucket: 'backups' })
    expect(status.keyId).toBe(crypto.backupKeyId(crypto.parseBackupKey(newKey)))
    expect(JSON.stringify(status)).not.toContain('very-secret')
    expect(JSON.stringify(await getBackupStatus())).not.toContain(newKey)
    expect(await revealBackupKey()).toBe(newKey)
    // Only the owner of the folder reads the file with the secrets
    expect((await stat(path.join(base, 'offsite.json'))).mode & 0o077).toBe(0)

    // Saving again keeps the key and the secret that were not typed again
    expect(await saveOffsite({ ...input, bucket: 'other', secretAccessKey: '' })).toEqual({
      newKey: null,
    })
    const saved = JSON.parse(await readFile(path.join(base, 'offsite.json'), 'utf8'))
    expect(saved).toMatchObject({
      key: newKey,
      storage: { bucket: 'other', secretAccessKey: 'very-secret' },
    })
  })

  it('keeps what worked when new settings fail the test', async () => {
    await saveOffsite(input)
    const before = await readFile(path.join(base, 'offsite.json'), 'utf8')
    callProvisioner.mockImplementation(async (method: string) =>
      method === 'GET'
        ? { running: false, exitCode: 1, error: 'The storage answered 403 AccessDenied' }
        : {}
    )
    await expect(saveOffsite({ ...input, bucket: 'wrong' })).rejects.toThrow(/403 AccessDenied/)
    expect(await readFile(path.join(base, 'offsite.json'), 'utf8')).toBe(before)
  })

  it('leaves nothing behind when the first settings fail the test', async () => {
    callProvisioner.mockImplementation(async (method: string) =>
      method === 'GET' ? { running: false, exitCode: 1, error: 'cannot be reached' } : {}
    )
    await expect(saveOffsite(input)).rejects.toThrow(/cannot be reached/)
    await expect(stat(path.join(base, 'offsite.json'))).rejects.toThrow()
  })

  it('takes the key of another server, and only a real one', async () => {
    const other = crypto.generateBackupKey()
    expect(await saveOffsite({ ...input, backupKey: other })).toEqual({ newKey: null })
    expect(await revealBackupKey()).toBe(other)
    await expect(saveOffsite({ ...input, backupKey: 'sbk1_wrong' })).rejects.toThrow(
      /not a Socket backup key/
    )
  })
})

describe('backups of a project with a stack of its own', () => {
  const ref = 'abcdefghijklmnopqrst'
  const stack = (): ProjectStack => ({ ...defaultStack(), ref, kind: 'stack' })
  const defaultName = toBackupName(now, 'scheduled')
  const projectName = toBackupName(now, 'manual')

  beforeEach(async () => {
    await mkdir(path.join(base, 'projects', ref), { recursive: true })
    await writeFile(path.join(base, defaultName), 'default')
    await writeFile(path.join(base, 'projects', ref, projectName), 'project')
  })

  it('are kept in a folder of their own', () => {
    expect(projectBackupDir(ref)).toBe(path.join(base, 'projects', ref))
  })

  it('never gives a folder for something that is not a project ID', () => {
    for (const bad of ['..', '../x', 'a/b', 'ABCDEFGH', '', 'abc']) {
      expect(projectBackupDir(bad)).toBeUndefined()
    }
  })

  it('lists and serves only the backups of the project that is asked about', async () => {
    expect((await listBackups()).map((backup) => backup.name)).toEqual([defaultName])
    expect(await getBackupPath(projectName)).toBeNull()

    await runWithProjectStack(stack(), async () => {
      expect((await listBackups()).map((backup) => backup.name)).toEqual([projectName])
      expect(await getBackupPath(projectName)).toBe(path.join(base, 'projects', ref, projectName))
      expect(await getBackupPath(defaultName)).toBeNull()
    })
  })

  it('starts jobs for that project only', async () => {
    await runWithProjectStack(stack(), async () => {
      await restoreBackup(projectName)
      resetBackupsForTests()
      await expect(restoreBackup(defaultName)).rejects.toThrow(/not found/)
    })
    expect(jobsStarted()).toEqual([{ type: 'restore', backup: projectName, source: 'local', ref }])
  })

  it('has no backups, and no error, before its first backup', async () => {
    const other = { ...stack(), ref: 'zyxwvutsrqponmlkjihg' }
    await runWithProjectStack(other, async () => expect(await listBackups()).toEqual([]))
  })

  it('removes a project\u2019s backups and leaves every other backup alone', async () => {
    await removeProjectBackups(ref)
    await expect(stat(path.join(base, 'projects', ref))).rejects.toThrow()
    expect((await stat(path.join(base, defaultName))).isFile()).toBe(true)

    await removeProjectBackups('../..')
    expect((await stat(base)).isDirectory()).toBe(true)
  })
})

describe('going back to any minute', () => {
  const on = (over: Record<string, unknown> = {}) =>
    put('pitr.json', {
      enabled: true,
      from: '2026-12-25T00:00:00.000Z',
      archiveBytes: 5,
      maxBytes: 100,
      days: 7,
      gapAt: null,
      error: null,
      checkedAt: now.toISOString(),
      ...over,
    })

  it('is off until it was turned on', async () => {
    const { pitr } = await getBackupStatus()
    expect(pitr).toMatchObject({ enabled: false, from: null, days: 7 })
    await expect(restoreToMoment('2026-12-25T10:00:00Z')).rejects.toThrow(
      /does not save its changes/
    )
    expect(jobsStarted()).toEqual([])
  })

  it('is turned on and off through the worker', async () => {
    await enablePitr()
    resetBackupsForTests()
    await disablePitr()
    expect(jobsStarted()).toEqual([
      { type: 'pitr-on', ref: 'default' },
      { type: 'pitr-off', ref: 'default' },
    ])
  })

  it('goes back only to a moment that is covered and has passed', async () => {
    vi.useFakeTimers({ now, toFake: ['Date'] })
    await on()
    await expect(restoreToMoment('2026-12-24T23:59:59Z')).rejects.toThrow(/before the earliest/)
    await expect(restoreToMoment('2026-12-26T12:00:01Z')).rejects.toThrow(/has not come yet/)
    await expect(restoreToMoment('yesterday')).rejects.toThrow(/not a point in time/)
    await expect(restoreToMoment(undefined)).rejects.toThrow(/not a point in time/)
    expect(jobsStarted()).toEqual([])
    await restoreToMoment('2026-12-26T11:30:15.700Z')
    expect(jobsStarted()).toEqual([
      { type: 'restore', moment: '2026-12-26T11:30:15.000Z', ref: 'default' },
    ])
  })

  it('offers no moment while changes were dropped', async () => {
    vi.useFakeTimers({ now, toFake: ['Date'] })
    await on({ gapAt: '2026-12-26T10:00:00Z', error: 'The space for saved changes was used up.' })
    expect((await getBackupStatus()).pitr.from).toBeNull()
    await expect(restoreToMoment('2026-12-26T11:00:00Z')).rejects.toThrow(/used up/)
  })

  it('opens a moment in a new project without touching this one', async () => {
    vi.useFakeTimers({ now, toFake: ['Date'] })
    await on()
    await restoreToNewProject({ moment: '2026-12-26T09:00:00Z' }, 'Copy', async () => ({
      ref: 'abcdefghijklmnopqrst',
    }))
    await vi.waitFor(() => expect(jobsStarted()).toHaveLength(1))
    expect(jobsStarted()[0]).toEqual({
      type: 'restore',
      ref: 'abcdefghijklmnopqrst',
      fromRef: 'default',
      moment: '2026-12-26T09:00:00.000Z',
    })
  })

  it('is looked after every ten minutes, and not while another job runs', async () => {
    await on({ checkedAt: new Date(now.getTime() - 9 * 60 * 1000).toISOString() })
    await runPitrTickIfDue(now)
    expect(jobsStarted()).toEqual([])
    await on({ checkedAt: new Date(now.getTime() - 11 * 60 * 1000).toISOString() })
    await put('job.json', {
      id: 'a',
      type: 'backup',
      state: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      steps: [],
    })
    await runPitrTickIfDue(now)
    expect(jobsStarted()).toEqual([])
    await rm(path.join(base, 'job.json'))
    await runPitrTickIfDue(now)
    expect(jobsStarted()).toEqual([{ type: 'pitr-tick', ref: 'default' }])
  })

  it('does not count the copy of a chosen moment as today\u2019s backup', async () => {
    await put(toBackupName(new Date(now.getTime() - 60 * 1000), 'moment' as never), 'x')
    await runBackupIfDue(now)
    expect(jobsStarted()).toEqual([{ type: 'backup', kind: 'scheduled', ref: 'default' }])
  })
})
