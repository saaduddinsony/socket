import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createDashboardSession, hasValidDashboardSession, isForeignWrite } from './dashboard-auth'
import {
  callerAddresses,
  guardedLogin,
  isLockedOut,
  LOCK_WINDOW_MS,
  markSignedOut,
  MAX_FAILED_ATTEMPTS,
  MAX_FAILED_ATTEMPTS_PER_PEER,
  mergeSignedOut,
  resetLoginGuard,
  sessionFingerprint,
} from './login-guard'

const wrong = () => false
const right = () => true

describe('login guard', () => {
  beforeEach(() => {
    resetLoginGuard()
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')
  })

  it('reads the claimed address and the one the gateway added', () => {
    expect(callerAddresses('203.0.113.9, 10.0.0.2')).toEqual({
      claimed: '203.0.113.9',
      peer: '10.0.0.2',
    })
    expect(callerAddresses('203.0.113.9')).toEqual({
      claimed: '203.0.113.9',
      peer: '203.0.113.9',
    })
    expect(callerAddresses(undefined, '10.0.0.7')).toEqual({
      claimed: '10.0.0.7',
      peer: '10.0.0.7',
    })
    expect(callerAddresses('')).toEqual({
      claimed: 'unknown',
      peer: 'unknown',
    })
  })

  it('locks an address after ten wrong logins and does not check the eleventh', () => {
    const caller = callerAddresses('203.0.113.9, 10.0.0.2')
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) expect(guardedLogin(caller, wrong)).toBe('wrong')
    const check = vi.fn(right)
    expect(guardedLogin(caller, check)).toBe('locked')
    expect(check).not.toHaveBeenCalled()
    // Someone else behind the same reverse proxy still gets in
    expect(guardedLogin(callerAddresses('203.0.113.10, 10.0.0.2'), right)).toBe('ok')
  })

  it('locks a caller that makes up a new address for every guess', () => {
    for (let i = 0; i < MAX_FAILED_ATTEMPTS_PER_PEER; i++) {
      expect(guardedLogin(callerAddresses(`198.51.100.${i}, 192.0.2.50`), wrong)).toBe('wrong')
    }
    expect(guardedLogin(callerAddresses('198.51.100.200, 192.0.2.50'), right)).toBe('locked')
    // A caller that reaches the gateway from elsewhere is not affected
    expect(guardedLogin(callerAddresses('198.51.100.200, 192.0.2.51'), right)).toBe('ok')
  })

  it('lets the address try again when the window is over', () => {
    const caller = callerAddresses('203.0.113.9')
    const start = 1_000_000
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) guardedLogin(caller, wrong, start)
    expect(isLockedOut(caller, start + LOCK_WINDOW_MS - 1)).toBe(true)
    expect(guardedLogin(caller, right, start + LOCK_WINDOW_MS + 1)).toBe('ok')
  })

  it('forgets the wrong logins of an address after a right one', () => {
    const caller = callerAddresses('203.0.113.9, 10.0.0.2')
    for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i++) guardedLogin(caller, wrong)
    expect(guardedLogin(caller, right)).toBe('ok')
    for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i++)
      expect(guardedLogin(caller, wrong)).toBe('wrong')
  })

  it('ends a signed-out session and leaves the others alone', () => {
    const first = createDashboardSession() as string
    const second = createDashboardSession() as string
    expect(first).not.toBe(second)
    markSignedOut(sessionFingerprint(first), Date.now() + 60_000)
    expect(hasValidDashboardSession(first)).toBe(false)
    expect(hasValidDashboardSession(second)).toBe(true)
  })

  it('takes over the signed-out sessions stored in the database', () => {
    const session = createDashboardSession() as string
    mergeSignedOut([
      {
        fingerprint: sessionFingerprint(session),
        expiresAtMs: Date.now() + 60_000,
      },
      { fingerprint: 'old', expiresAtMs: Date.now() - 1 },
    ])
    expect(hasValidDashboardSession(session)).toBe(false)
  })
})

describe('isForeignWrite', () => {
  const base = {
    origin: null,
    fetchSite: null,
    hosts: ['dashboard.example.com', 'studio:3001'],
  }

  it('lets reads through wherever they come from', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(isForeignWrite({ ...base, method, fetchSite: 'cross-site' })).toBe(false)
    }
  })

  it('lets the dashboard and scripts write', () => {
    expect(isForeignWrite({ ...base, method: 'POST' })).toBe(false)
    expect(
      isForeignWrite({
        ...base,
        method: 'POST',
        origin: 'https://dashboard.example.com',
        fetchSite: 'same-origin',
      })
    ).toBe(false)
    // The gateway passes the name on without the port
    expect(
      isForeignWrite({
        method: 'DELETE',
        origin: 'http://localhost:8000',
        fetchSite: null,
        hosts: ['localhost', 'studio:3001'],
      })
    ).toBe(false)
  })

  it('refuses writes from other sites, also of the same domain', () => {
    for (const request of [
      { origin: 'https://evil.example', fetchSite: 'cross-site' },
      { origin: 'https://app.example.com', fetchSite: 'same-site' },
      { origin: 'https://app.example.com', fetchSite: null },
      { origin: 'null', fetchSite: null },
      { origin: null, fetchSite: 'same-site' },
    ]) {
      expect(isForeignWrite({ ...base, ...request, method: 'POST' })).toBe(true)
    }
  })
})
