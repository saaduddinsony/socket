import { describe, expect, it } from 'vitest'

import { describeMove, describeProgress, describeResult } from './FilesLocation.utils'

describe('what the page says about a move', () => {
  it('counts files and size', () => {
    const progress = { files: 1200, ofFiles: 2400, bytes: 1024, ofBytes: 4096 }
    expect(describeProgress({ state: 'running', progress })).toEqual({
      text: '1,200 of 2,400 files, 1 KB of 4 KB',
      percent: 25,
    })
    expect(describeProgress({ state: 'running' })).toBeNull()
  })

  it('says what a bucket holds already', () => {
    const next = {
      endpoint: 'https://s3.example.com',
      region: 'eu',
      bucket: 'files',
      pathStyle: true,
      accessKey: 'key',
    }
    expect(describeMove({ files: 0, bytes: 0, found: 3 }, next)).toBe(
      'Moving copies 0 files (0 bytes) to the bucket “files” at https://s3.example.com. 3 files of this project are in it already.'
    )
    expect(describeMove({ files: 1, bytes: 1024, found: 0 }, next)).not.toContain('already')
  })

  it('does not hide files that were missing before', () => {
    const job = { state: 'done', kind: 'move' } as const
    const result = { files: 1, bytes: 1024, missingBefore: 0 }
    expect(describeResult({ ...job, result }, true)).toBe(
      'Moved 1 file (1 KB) to the S3 bucket. Each file was checked.'
    )
    expect(describeResult({ ...job, result: { ...result, missingBefore: 2 } }, false)).toContain(
      '2 files listed in the database were missing before the move already'
    )
  })

  it('says what was kept when the copy was removed', () => {
    const result = { removed: 3, kept: 1 }
    expect(describeResult({ state: 'done', kind: 'clear', result }, true)).toContain(
      '1 file stayed'
    )
    expect(describeResult({ state: 'done', kind: 'check', result }, true)).toBeNull()
  })
})
