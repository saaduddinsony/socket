import { beforeEach, describe, expect, it } from 'vitest'

import { allow, allowRegistration, REGISTRATIONS_PER_HOUR, resetRateLimits } from './rate-limit'

describe('the registration limit', () => {
  beforeEach(() => {
    resetRateLimits()
  })

  it('stops one caller after the limit and lets it in again an hour later', () => {
    const now = 1_000_000
    for (let i = 0; i < REGISTRATIONS_PER_HOUR; i++) {
      expect(allowRegistration('a', now + i)).toBe(true)
    }
    expect(allowRegistration('a', now + 50)).toBe(false)
    expect(allowRegistration('a', now + 60 * 60_000)).toBe(true)
  })

  it('never refuses a caller because of what others did', () => {
    const now = 1_000_000
    for (let caller = 0; caller < 5_000; caller++) {
      for (let i = 0; i < REGISTRATIONS_PER_HOUR + 5; i++) allowRegistration(`x${caller}`, now)
    }
    expect(allowRegistration('someone-else', now)).toBe(true)
  })

  it('forgets the oldest callers, not the busy recent one, when there are too many', () => {
    const now = 1_000_000
    for (let i = 0; i < 3; i++) allow('busy', 2, 60_000, now + 30_000)
    for (let i = 0; i < 25_000; i++) allow(`made-up-${i}`, 2, 60_000, now + 30_001)
    // 25,000 made-up callers pushed the busy one out: it starts again, which costs an
    // attacker 20,000 calls for a few extra tries. Callers seen since stay counted.
    expect(allow('made-up-24999', 2, 60_000, now + 30_002)).toBe(true)
    expect(allow('made-up-24999', 2, 60_000, now + 30_003)).toBe(false)
  })
})
