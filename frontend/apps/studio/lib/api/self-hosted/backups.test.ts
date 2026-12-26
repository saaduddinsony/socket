import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getBackupPath,
  getExpiredBackups,
  listBackups,
  parseBackupName,
  projectBackupDir,
  removeProjectBackups,
  toBackupName,
  type BackupKind,
} from './backups'
import { defaultStack, runWithProjectStack, type ProjectStack } from './project-stack'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))

const now = new Date('2026-12-26T12:00:00.000Z')
const backup = (daysAgo: number, kind: BackupKind = 'scheduled') => {
  const date = new Date(now.getTime() - daysAgo * 24 * 60 * 60 * 1000)
  return {
    name: toBackupName(date, kind),
    kind,
    createdAt: date.toISOString(),
    sizeBytes: 1,
  }
}

describe('backup names', () => {
  it('can be read back', () => {
    const name = toBackupName(now, 'manual')
    expect(name).toBe('socket-20261226T120000Z-manual.dump')
    expect(parseBackupName(name)).toEqual({
      kind: 'manual',
      createdAt: now.toISOString(),
    })
  })

  it.each(['../../etc/passwd', 'socket-20261226T120000Z-manual.dump.partial', 'other.dump'])(
    'refuses %s',
    (name) => {
      expect(parseBackupName(name)).toBeNull()
    }
  )
})

describe('getExpiredBackups', () => {
  it('returns scheduled backups past their retention, oldest first', () => {
    const backups = [backup(1), backup(8), backup(9), backup(30, 'manual')]
    expect(getExpiredBackups(backups, 7, now)).toEqual([backups[2], backups[1]])
  })

  it('never returns the only backup, however old it is', () => {
    expect(getExpiredBackups([backup(100)], 7, now)).toEqual([])
  })
})

describe('backups of a project with a stack of its own', () => {
  const ref = 'abcdefghijklmnopqrst'
  const stack = (): ProjectStack => ({ ...defaultStack(), ref, kind: 'stack' })
  const defaultName = toBackupName(now, 'scheduled')
  const projectName = toBackupName(now, 'manual')
  let base: string

  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'socket-backups-'))
    vi.stubEnv('SOCKET_BACKUP_DIR', base)
    await mkdir(path.join(base, 'projects', ref), { recursive: true })
    await writeFile(path.join(base, defaultName), 'default')
    await writeFile(path.join(base, 'projects', ref, projectName), 'project')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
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
