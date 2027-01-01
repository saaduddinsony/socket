import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../oauth/safe-fetch', async (orig) => {
  const actual = (await orig()) as object
  return { ...actual, fetchPublicJson: vi.fn() }
})

import { fetchPublicJson } from '../oauth/safe-fetch'
import { claimsWithAddress, fetchUserInfo } from './flow'
import type { IdTokenClaims } from './verify'

const provider = { userinfoEndpoint: 'https://idp.example.com/userinfo' }

const idClaims = (over: Partial<IdTokenClaims> = {}): IdTokenClaims => ({
  sub: 'subject-1',
  email: undefined,
  emailVerified: false,
  ...over,
})

beforeEach(() => vi.mocked(fetchPublicJson).mockReset())
afterEach(() => vi.clearAllMocks())

// Okta and others leave the address out of the ID token when an access token is issued, and keep
// it at userinfo. The address is read there for the same subject the ID token named.
describe('reading the address from userinfo', () => {
  it('fills the address from userinfo when the ID token has none and the subject matches', async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      sub: 'subject-1',
      email: 'Person@Acme.com',
      email_verified: true,
    })
    const out = await claimsWithAddress(idClaims(), provider, 'access-token')
    expect(out.email).toBe('person@acme.com')
    expect(out.emailVerified).toBe(true)
    // the access token is sent as a bearer credential to the discovered userinfo endpoint
    expect(vi.mocked(fetchPublicJson).mock.calls[0][0]).toBe('https://idp.example.com/userinfo')
    expect(vi.mocked(fetchPublicJson).mock.calls[0][1]).toMatchObject({
      headers: { authorization: 'Bearer access-token' },
    })
  })

  it('carries userinfo email_verified through: a false there stays not verified', async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      sub: 'subject-1',
      email: 'person@acme.com',
      email_verified: false,
    })
    const out = await claimsWithAddress(idClaims(), provider, 'access-token')
    expect(out.email).toBe('person@acme.com')
    expect(out.emailVerified).toBe(false)
  })

  it('ignores a userinfo answer whose subject is not the one the ID token named', async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      sub: 'someone-else',
      email: 'attacker@acme.com',
      email_verified: true,
    })
    const out = await claimsWithAddress(idClaims(), provider, 'access-token')
    expect(out.email).toBeUndefined()
  })

  it('does not call userinfo when the ID token already carries the address', async () => {
    const out = await claimsWithAddress(
      idClaims({ email: 'person@acme.com', emailVerified: true }),
      provider,
      'access-token'
    )
    expect(out.email).toBe('person@acme.com')
    expect(vi.mocked(fetchPublicJson)).not.toHaveBeenCalled()
  })

  it('does not call userinfo when there is no access token or no userinfo endpoint', async () => {
    expect((await claimsWithAddress(idClaims(), provider, undefined)).email).toBeUndefined()
    expect((await claimsWithAddress(idClaims(), {}, 'access-token')).email).toBeUndefined()
    expect(vi.mocked(fetchPublicJson)).not.toHaveBeenCalled()
  })

  it('fetchUserInfo returns null when the provider published no userinfo endpoint', async () => {
    expect(await fetchUserInfo({}, 'access-token')).toBeNull()
    expect(vi.mocked(fetchPublicJson)).not.toHaveBeenCalled()
  })
})
