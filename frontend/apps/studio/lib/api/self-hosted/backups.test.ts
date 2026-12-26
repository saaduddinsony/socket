import { describe, expect, it, vi } from 'vitest'

import { getExpiredBackups, parseBackupName, toBackupName, type BackupKind } from './backups'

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
