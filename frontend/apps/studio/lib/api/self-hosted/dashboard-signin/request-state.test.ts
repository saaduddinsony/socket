import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { beginRequest, pkceChallenge, readRequest, safeReturnPath } from './request-state'

beforeEach(() => vi.stubEnv('AUTH_JWT_SECRET', 'a-stack-secret'))
afterEach(() => vi.unstubAllEnvs())

describe('company sign-in request state', () => {
  it('begins a request with state, nonce and a correct PKCE challenge', () => {
    const begun = beginRequest('/project/abc')!
    expect(begun.state).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(begun.nonce).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(begun.state).not.toBe(begun.nonce)
    // the cookie is opaque, but reading it back with the right state yields the stored request
    const read = readRequest(begun.cookie, begun.state)!
    expect(read.nonce).toBe(begun.nonce)
    expect(read.returnTo).toBe('/project/abc')
    // the challenge is S256 of the verifier
    expect(begun.challenge).toBe(createHash('sha256').update(read.verifier).digest('base64url'))
  })

  it('refuses a cookie whose state does not match what the provider returned', () => {
    const begun = beginRequest('/')!
    expect(readRequest(begun.cookie, 'a-different-state')).toBeNull()
    expect(readRequest(begun.cookie, '')).toBeNull()
  })

  it('refuses a tampered cookie', () => {
    const begun = beginRequest('/')!
    const [v, p, s] = begun.cookie.split('.')
    expect(readRequest(`${v}.${p}x.${s}`, begun.state)).toBeNull() // payload changed
    expect(readRequest(`${v}.${p}.${s.slice(0, -2)}AA`, begun.state)).toBeNull() // signature changed
    expect(readRequest(`v9.${p}.${s}`, begun.state)).toBeNull() // version changed
  })

  it('refuses an expired cookie', () => {
    const begun = beginRequest('/', 1_000_000_000_000)!
    expect(readRequest(begun.cookie, begun.state, 1_000_000_000_000 + 11 * 60 * 1000)).toBeNull()
  })

  it('refuses a cookie signed under a different server secret', () => {
    const begun = beginRequest('/')!
    vi.stubEnv('AUTH_JWT_SECRET', 'someone-elses-secret')
    expect(readRequest(begun.cookie, begun.state)).toBeNull()
  })

  it('keeps only a local return path', () => {
    expect(safeReturnPath('/project/abc')).toBe('/project/abc')
    expect(safeReturnPath('//evil.com')).toBe('/')
    expect(safeReturnPath('https://evil.com')).toBe('/')
    expect(safeReturnPath('/\\evil.com')).toBe('/')
    expect(safeReturnPath('relative')).toBe('/')
    expect(safeReturnPath(undefined)).toBe('/')
    // a bad returnTo in the cookie is also neutralised on read
    const begun = beginRequest('https://evil.com')!
    expect(readRequest(begun.cookie, begun.state)!.returnTo).toBe('/')
  })

  it('returns null when the server has no secret', () => {
    vi.stubEnv('AUTH_JWT_SECRET', '')
    expect(beginRequest('/')).toBeNull()
  })

  it('pkceChallenge matches the spec example shape', () => {
    expect(pkceChallenge('verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })
})
