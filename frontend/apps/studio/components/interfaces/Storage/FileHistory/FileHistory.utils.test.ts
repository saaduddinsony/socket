import { describe, expect, it } from 'vitest'

import { describePreview, describeRule, ruleChanged, statusLabel } from './FileHistory.utils'

const preview = (versions: number, files: number, bytes: number, deleteMarkers = 0) => ({
  versions,
  deleteMarkers,
  bytes,
  files,
  examples: [],
  totalVersions: versions,
  totalBytes: bytes,
})

describe('file history wording', () => {
  it('names the three states of a bucket', () => {
    expect(statusLabel('DISABLED')).toBe('Off')
    expect(statusLabel('ENABLED')).toBe('On')
    expect(statusLabel('SUSPENDED')).toBe('Paused')
  })

  it('says plainly when a rule would delete nothing right now', () => {
    expect(describePreview(preview(0, 0, 0))).toBe('Right now this rule would delete nothing.')
  })

  it('counts versions, files and size, in singular and plural', () => {
    expect(describePreview(preview(1, 1, 1024))).toContain('1 old version of 1 file,')
    expect(describePreview(preview(12, 3, 1024))).toContain('12 old versions of 3 files,')
  })

  it('describes a rule with and without versions that are always kept', () => {
    expect(describeRule({ enabled: true, days: 30, keep: null })).toBe(
      'Old versions are deleted 30 days after a newer version replaced them.'
    )
    expect(describeRule({ enabled: true, days: 1, keep: 1 })).toBe(
      'Old versions are deleted 1 day after a newer version replaced them, except the newest old version of each file.'
    )
    expect(describeRule({ enabled: true, days: 7, keep: 5 })).toContain('except the 5 newest old versions of each file')
  })

  it('knows when the form differs from what is saved', () => {
    const saved = { enabled: true, days: 30, keep: 3 }
    expect(ruleChanged(null, saved)).toBe(true)
    expect(ruleChanged(saved, { ...saved })).toBe(false)
    expect(ruleChanged(saved, { ...saved, keep: null })).toBe(true)
    expect(ruleChanged(saved, { ...saved, enabled: false })).toBe(true)
  })
})
