import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { IdTokenError, verifyIdToken, type Jwk } from './verify'

const ISSUER = 'https://id.acme.com'
const CLIENT = 'client-123'
const NONCE = 'nonce-abc'
const NOW = 1_800_000_000_000 // fixed "now" in ms

function b64url(obj: unknown) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

/** A provider signer: an EC or RSA key, its JWKS, and a way to mint a token. */
function provider(kind: 'ec' | 'rsa', kid = 'k1') {
  const { publicKey, privateKey } =
    kind === 'ec'
      ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
      : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as Jwk), kid, use: 'sig' }
  const alg = kind === 'ec' ? 'ES256' : 'RS256'

  const mint = (claims: Record<string, unknown>, opts: { alg?: string; kid?: string } = {}) => {
    const header = b64url({ alg: opts.alg ?? alg, typ: 'JWT', kid: opts.kid ?? kid })
    const payload = b64url(claims)
    const input = `${header}.${payload}`
    if ((opts.alg ?? alg) === 'none') return `${input}.`
    const sig =
      kind === 'ec'
        ? crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' })
        : crypto.sign('sha256', Buffer.from(input), privateKey)
    return `${input}.${sig.toString('base64url')}`
  }
  return { jwk, mint }
}

const base = {
  iss: ISSUER,
  aud: CLIENT,
  sub: 'subject-1',
  nonce: NONCE,
  exp: Math.floor(NOW / 1000) + 300,
  iat: Math.floor(NOW / 1000),
  email: 'Person@Acme.com',
  email_verified: true,
}

const check = (token: string, jwks: Jwk[], over: Partial<Parameters<typeof verifyIdToken>[1]> = {}) =>
  verifyIdToken(token, { issuer: ISSUER, clientId: CLIENT, jwks, nonce: NONCE, now: NOW, ...over })

describe('verifying a provider ID token', () => {
  it('accepts a good ES256 token and normalises its claims', () => {
    const p = provider('ec')
    const claims = check(p.mint(base), [p.jwk])
    expect(claims).toEqual({
      sub: 'subject-1',
      email: 'person@acme.com', // lower-cased
      emailVerified: true,
      hd: undefined,
      tid: undefined,
    })
  })

  it('accepts a good RS256 token', () => {
    const p = provider('rsa')
    expect(check(p.mint(base), [p.jwk]).sub).toBe('subject-1')
  })

  it('returns the organisation claims when present', () => {
    const p = provider('ec')
    expect(check(p.mint({ ...base, hd: 'acme.com' }), [p.jwk]).hd).toBe('acme.com')
    const m = provider('ec')
    expect(check(m.mint({ ...base, tid: 'tenant-9' }), [m.jwk]).tid).toBe('tenant-9')
  })

  it('refuses the "none" algorithm', () => {
    const p = provider('ec')
    expect(() => check(p.mint(base, { alg: 'none' }), [p.jwk])).toThrow(IdTokenError)
  })

  it('refuses a tampered signature', () => {
    const p = provider('ec')
    const token = p.mint(base)
    const broken = token.slice(0, -4) + (token.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA')
    expect(() => check(broken, [p.jwk])).toThrow(IdTokenError)
  })

  it('refuses a token signed by another key', () => {
    const real = provider('ec')
    const impostor = provider('ec') // same kid, different key
    expect(() => check(impostor.mint(base), [real.jwk])).toThrow(/signature/)
  })

  it('refuses a different issuer, a different audience, and a shared audience without azp', () => {
    const p = provider('ec')
    expect(() => check(p.mint({ ...base, iss: 'https://evil.example.com' }), [p.jwk])).toThrow(/issuer/)
    expect(() => check(p.mint({ ...base, aud: 'someone-else' }), [p.jwk])).toThrow(/this server/)
    expect(() => check(p.mint({ ...base, aud: [CLIENT, 'other'] }), [p.jwk])).toThrow(/other clients/)
    // with azp naming us, a multi-audience token is fine
    expect(check(p.mint({ ...base, aud: [CLIENT, 'other'], azp: CLIENT }), [p.jwk]).sub).toBe('subject-1')
  })

  it('refuses an expired token and one dated in the future', () => {
    const p = provider('ec')
    expect(() => check(p.mint({ ...base, exp: Math.floor(NOW / 1000) - 3600 }), [p.jwk])).toThrow(/expired/)
    expect(() => check(p.mint({ ...base, iat: Math.floor(NOW / 1000) + 3600 }), [p.jwk])).toThrow(/future/)
  })

  it('refuses a missing or wrong nonce', () => {
    const p = provider('ec')
    const { nonce, ...noNonce } = base
    expect(() => check(p.mint(noNonce), [p.jwk])).toThrow(/nonce/)
    expect(() => check(p.mint({ ...base, nonce: 'other' }), [p.jwk])).toThrow(/nonce/)
  })

  it('refuses a token whose kid matches no key, and one of several keys with no kid', () => {
    const p = provider('ec', 'k1')
    expect(() => check(p.mint(base, { kid: 'unknown' }), [p.jwk])).toThrow(/matches/)
    const a = provider('ec', 'ka')
    const b = provider('ec', 'kb')
    const token = a.mint(base, { kid: undefined as unknown as string })
    // strip the kid from the header to simulate a token that names no key
    const [, payload, sig] = token.split('.')
    const noKid = `${Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' })).toString('base64url')}.${payload}.${sig}`
    expect(() => check(noKid, [a.jwk, b.jwk])).toThrow(/names no key/)
  })

  it('treats email_verified that is not true as not verified', () => {
    const p = provider('ec')
    expect(check(p.mint({ ...base, email_verified: false }), [p.jwk]).emailVerified).toBe(false)
    expect(check(p.mint({ ...base, email_verified: 'true' }), [p.jwk]).emailVerified).toBe(true)
  })

  // Microsoft Entra does not send email_verified; it sends xms_edov when the optional claim is on.
  describe('Microsoft Entra email verification (xms_edov)', () => {
    const MS_ISSUER = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0'
    const msBase = { ...base, iss: MS_ISSUER }
    const checkMs = (token: string, jwks: Jwk[]) =>
      verifyIdToken(token, { issuer: MS_ISSUER, clientId: CLIENT, jwks, nonce: NONCE, now: NOW })

    it('accepts xms_edov true as a verified address when no email_verified is sent', () => {
      const p = provider('ec')
      const { email_verified, ...noFlag } = msBase
      expect(checkMs(p.mint({ ...noFlag, xms_edov: true }), [p.jwk]).emailVerified).toBe(true)
      expect(checkMs(p.mint({ ...noFlag, xms_edov: 'true' }), [p.jwk]).emailVerified).toBe(true)
    })

    it('treats a missing or false xms_edov as not verified', () => {
      const p = provider('ec')
      const { email_verified, ...noFlag } = msBase
      expect(checkMs(p.mint(noFlag), [p.jwk]).emailVerified).toBe(false)
      expect(checkMs(p.mint({ ...noFlag, xms_edov: false }), [p.jwk]).emailVerified).toBe(false)
    })

    it('reads xms_edov only for a Microsoft issuer, not for any other provider', () => {
      const p = provider('ec')
      // Same claim, but the issuer is not Microsoft's: xms_edov must not stand in for verification.
      const { email_verified, ...noFlag } = base
      expect(check(p.mint({ ...noFlag, xms_edov: true }), [p.jwk]).emailVerified).toBe(false)
    })
  })
})
