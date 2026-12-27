import { describe, expect, it } from 'vitest'

import { describeCopy, formatBehind } from './read-copies'

const following = (delay: any) => describeCopy({ state: 'following', delay, copying: null })

describe('what is said about a read copy', () => {
  it('gives the delay as the most it can be, rounded up', () => {
    expect(formatBehind(1)).toBe('1 second')
    expect(formatBehind(2100)).toBe('3 seconds')
    expect(formatBehind(5 * 60_000)).toBe('5 minutes')
    expect(formatBehind(3 * 3600_000)).toBe('3 hours')
    expect(following({ upToDate: false, atMostMs: 2100, bytes: 9 })).toEqual({
      label: 'At most 3 seconds behind',
      tone: 'good',
    })
  })

  it('never calls a copy up to date that is not known to be', () => {
    expect(following({ upToDate: true, atMostMs: 0, bytes: 0 }).label).toBe('Up to date')
    expect(following(null).label).toBe('Not measured')
    expect(following({ upToDate: false, atMostMs: null, bytes: 5 }).label).toBe('Behind')
    expect(following({ upToDate: false, atMostMs: 120_000, bytes: 5 }).tone).toBe('waiting')
  })

  it('names the other states', () => {
    const of = (state: any, copying: any = null) => describeCopy({ state, delay: null, copying }).label
    expect(of('copying', { doneBytes: 50, totalBytes: 100 })).toBe('Being copied, 50%')
    expect(of('copying', { doneBytes: 200, totalBytes: 100 })).toBe('Being copied, 99%')
    expect(of('copying')).toBe('Being copied')
    expect(of('lost')).toBe('Fell too far behind')
    expect(of('unreachable')).toBe('Not answering')
  })
})
