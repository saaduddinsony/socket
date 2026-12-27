import { describe, expect, it } from 'vitest'

import { describePreview, describeRule, readWholeNumber } from './FileVersions.utils'

describe('the clean-up rule in words', () => {
  it('says what is kept', () => {
    expect(describeRule({ days: 1, keep: 0 })).toBe(
      'Old versions are removed 1 day after they were replaced or deleted.'
    )
    expect(describeRule({ days: 30, keep: 1 })).toBe(
      'Old versions are removed 30 days after they were replaced or deleted, except the newest one of each file.'
    )
    expect(describeRule({ days: 30, keep: 5 })).toBe(
      'Old versions are removed 30 days after they were replaced or deleted, except the newest 5 of each file.'
    )
  })

  it('says what goes, and warns when a deleted file loses its last copy', () => {
    expect(describePreview({ versions: 0, bytes: 0, lastCopies: 0 })).toMatch(/removes nothing/)
    expect(describePreview({ versions: 1, bytes: 1024, lastCopies: 0 })).toBe(
      'This rule removes 1 old version (1 KB) as soon as it is saved.'
    )
    expect(describePreview({ versions: 1200, bytes: 1024, lastCopies: 2 })).toMatch(
      /1,200 old versions .* 2 deleted files can no longer be brought back/
    )
  })
})

describe('numbers people type', () => {
  it('takes whole numbers inside the limits only', () => {
    expect(readWholeNumber(' 30 ', 1, 3650)).toBe(30)
    for (const text of ['', '0', '3651', '1.5', '-2', '1e2', 'ten']) {
      expect(readWholeNumber(text, 1, 3650), text).toBeNull()
    }
  })
})
