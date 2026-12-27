import { describe, expect, it } from 'vitest'

import type { BackupFile, BackupJob } from '@/lib/api/self-hosted/backups'
import {
  formatSize,
  jobTitle,
  kindLabel,
  momentFromInput,
  showJob,
  stepDetail,
  stepPercent,
  toInputValue,
  whatIsInside,
} from './Backups.utils'

const job = (over: Partial<BackupJob>): BackupJob =>
  ({
    id: 'a',
    type: 'backup',
    ref: 'default',
    state: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
    error: null,
    steps: [],
    ...over,
  }) as BackupJob

describe('what the Backups page shows', () => {
  it('writes sizes the way people read them', () => {
    expect(formatSize(0)).toBe('0 B')
    expect(formatSize(1536)).toBe('1.5 KB')
    expect(formatSize(80 * 1024 * 1024)).toBe('80.0 MB')
  })

  it('prefers the share of data over the count of tables', () => {
    const step = { key: 'database', label: 'Database', state: 'running', done: 73, total: 90 }
    expect(stepPercent({ ...step, percent: 9 } as never)).toBe(9)
    expect(stepPercent(step as never)).toBe(81)
    expect(stepPercent({ key: 'check', label: 'Check', state: 'running' } as never)).toBeNull()
  })

  it('never shows more than 100 percent', () => {
    const step = { key: 'files', label: 'Files', state: 'running', done: 12, total: 10 }
    expect(stepPercent(step as never)).toBe(100)
  })

  it('names a step by what was counted', () => {
    const step = {
      key: 'database',
      label: 'Database',
      state: 'done',
      done: 3,
      total: 3,
      unit: 'tables',
    }
    expect(stepDetail(step as never)).toContain('3')
    expect(stepDetail(step as never)).toContain('tables')
  })

  it('titles a job by its kind and how it ended', () => {
    expect(jobTitle(job({}))).toBe('Backing up')
    expect(jobTitle(job({ type: 'restore', state: 'done' }))).toBe('Restore finished')
    expect(jobTitle(job({ type: 'undo', state: 'failed' }))).toBe('Undoing the restore failed')
  })

  it('keeps a finished job in view for ten minutes and a failed one for a day', () => {
    const ended = '2026-01-01T00:00:00.000Z'
    const after = (minutes: number) => new Date(Date.parse(ended) + minutes * 60000)
    expect(showJob(null, after(0))).toBe(false)
    expect(showJob(job({}), after(5000))).toBe(true)
    expect(showJob(job({ state: 'done', finishedAt: ended }), after(9))).toBe(true)
    expect(showJob(job({ state: 'done', finishedAt: ended }), after(11))).toBe(false)
    expect(showJob(job({ state: 'failed', finishedAt: ended }), after(600))).toBe(true)
    expect(showJob(job({ state: 'failed', finishedAt: ended }), after(25 * 60))).toBe(false)
  })

  it('says what a backup holds', () => {
    const backup = { name: 'x', sizeBytes: 2048, local: true, files: { count: 1, bytes: 15 } }
    expect(whatIsInside(backup as BackupFile)).toBe('Database, 2.0 KB · 1 file, 15 B')
    expect(whatIsInside({ ...backup, files: null } as BackupFile)).toBe('Database, 2.0 KB')
    expect(whatIsInside({ ...backup, files: null, filesOutside: true } as BackupFile)).toBe(
      'Database, 2.0 KB · without files, these are in S3'
    )
    expect(whatIsInside({ ...backup, local: false } as BackupFile)).toBe('Database and files')
  })
})

describe('choosing a moment', () => {
  it('reads the field as the person\u2019s own time and gives it its zone', () => {
    const typed = '2026-03-04T05:06:07'
    expect(momentFromInput(typed)).toBe(new Date(2026, 2, 4, 5, 6, 7).toISOString())
    expect(momentFromInput('2026-03-04T05:06')).toBe(new Date(2026, 2, 4, 5, 6).toISOString())
    // and back, so the field can be filled with the earliest moment
    expect(toInputValue(momentFromInput(typed)!)).toBe(typed)
  })

  it('has no moment while the field is empty or half typed', () => {
    for (const value of ['', '2026-03-04', '2026-03-04T', '2026-13-40T05:06', 'now']) {
      expect(momentFromInput(value), value).toBeNull()
    }
  })

  it('names the copy of a chosen moment in the list', () => {
    expect(kindLabel('moment')).toBe('Chosen moment')
    expect(kindLabel('scheduled')).toBe('Scheduled')
    expect(kindLabel('manual')).toBe('Manual')
  })
})
