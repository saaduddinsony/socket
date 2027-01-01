import { beforeEach, describe, expect, it } from 'vitest'

import {
  allow,
  allowRegistration,
  COMPANY_CALLBACK_FAILURES,
  COMPANY_CALLBACK_FAILURES_PER_PEER,
  companyCallbackLockedOut,
  recordFailedCompanyCallback,
  recordGoodCompanyCallback,
  REGISTRATIONS_PER_HOUR,
  resetCompanyCallbackLimit,
  resetRateLimits,
} from './rate-limit'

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

describe('the company sign-in callback limit', () => {
  beforeEach(() => resetCompanyCallbackLimit())
  // A distinct peer each time, so only the claimed address is under test unless stated.
  const from = (claimed: string, peer = `peer-${claimed}`) => ({ claimed, peer })

  it('locks a claimed address only after enough FAILED callbacks, then frees it after the window', () => {
    const now = 2_000_000
    const who = from('203.0.113.7')
    // A caller with no failures is never locked, however many times it is checked.
    for (let i = 0; i < 100; i++) expect(companyCallbackLockedOut(who, now)).toBe(false)
    for (let i = 0; i < COMPANY_CALLBACK_FAILURES; i++) recordFailedCompanyCallback(who, now + i)
    expect(companyCallbackLockedOut(who, now + 50)).toBe(true)
    expect(companyCallbackLockedOut(who, now + 60_000 + 1)).toBe(false)
  })

  it('counts each claimed address on its own', () => {
    const now = 2_000_000
    for (let i = 0; i < COMPANY_CALLBACK_FAILURES + 5; i++)
      recordFailedCompanyCallback(from('203.0.113.7'), now)
    expect(companyCallbackLockedOut(from('198.51.100.9'), now)).toBe(false)
  })

  it('a successful callback clears the claimed count', () => {
    const now = 2_000_000
    const who = from('203.0.113.7')
    for (let i = 0; i < COMPANY_CALLBACK_FAILURES; i++) recordFailedCompanyCallback(who, now)
    expect(companyCallbackLockedOut(who, now)).toBe(true)
    recordGoodCompanyCallback(who)
    expect(companyCallbackLockedOut(who, now)).toBe(false)
  })

  it('caps a shared peer too, so swapping the claimed value each time does not get round it', () => {
    const now = 2_000_000
    // A new made-up claimed value each time, but the same gateway peer.
    for (let i = 0; i < COMPANY_CALLBACK_FAILURES_PER_PEER; i++) {
      recordFailedCompanyCallback({ claimed: `made-up-${i}`, peer: 'gw' }, now)
    }
    expect(companyCallbackLockedOut({ claimed: 'made-up-fresh', peer: 'gw' }, now)).toBe(true)
  })
})
