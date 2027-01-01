import crypto from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  acceptedPublicKeys,
  endPastPairs,
  forgetPastPairs,
  KEEP_PAST_DAYS,
  learnPair,
  newKeyPair,
  OWN_KEY_PREFIX,
  signWithPair,
  stopPair,
  startPair,
} from './pairs'
import { type Signing, SigningStepError } from './state'

const base: Signing = {
  step: 'settled',
  current: {
    kid: 'socket-secret',
    secret: 's',
    anonKey: 'a',
    serviceKey: 'r',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  changedAt: '2026-01-01T00:00:00.000Z',
}
const kids = (s: Signing) => acceptedPublicKeys(s).map((k) => k.kid)
const at = (days: number) => new Date(Date.parse(base.changedAt) + days * 86400_000)

describe('a sign-in key pair', () => {
  it('is an ES256 P-256 public key with an own name, and a private part kept apart', () => {
    const pair = newKeyPair()
    expect(pair.publicKey).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' })
    expect(pair.publicKey.kid.startsWith(OWN_KEY_PREFIX)).toBe(true)
    expect(pair.publicKey).not.toHaveProperty('d')
    expect(typeof pair.privatePart).toBe('string')
  })

  it('signs a token that its public key verifies, and a changed one does not', () => {
    const pair = newKeyPair()
    const token = signWithPair({ role: 'authenticated', sub: 'u1' }, pair)
    const [head, body, sig] = token.split('.')
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toMatchObject({
      alg: 'ES256',
      kid: pair.publicKey.kid,
    })
    const key = crypto.createPublicKey({ key: pair.publicKey, format: 'jwk' })
    const ok = crypto.verify(
      'sha256',
      Buffer.from(`${head}.${body}`),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sig, 'base64url')
    )
    expect(ok).toBe(true)
    const bad = crypto.verify(
      'sha256',
      Buffer.from(`${head}.${body}x`),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sig, 'base64url')
    )
    expect(bad).toBe(false)
  })
})

describe('turning sign-in tokens on, off and ending them', () => {
  it('learns the key before signing with it, then signs', () => {
    const a = newKeyPair()
    const learned = learnPair(base, a)
    expect(learned.pairs?.next?.publicKey.kid).toBe(a.publicKey.kid)
    expect(learned.pairs?.pair).toBeUndefined()
    // the public key is already accepted while only being learned
    expect(kids(learned)).toContain(a.publicKey.kid)
    const using = startPair(learned)
    expect(using.pairs?.pair?.publicKey.kid).toBe(a.publicKey.kid)
    expect(using.pairs?.next).toBeUndefined()
  })

  it('retires the old pair for 7 days when a new one takes over, both accepted meanwhile', () => {
    const a = newKeyPair(at(0))
    const b = newKeyPair(at(1))
    const using = startPair(learnPair(base, a, at(0)), at(0))
    const second = startPair(learnPair(using, b, at(1)), at(1))
    expect(second.pairs?.pair?.publicKey.kid).toBe(b.publicKey.kid)
    expect(second.pairs?.past?.map((p) => p.publicKey.kid)).toEqual([a.publicKey.kid])
    expect(kids(second).sort()).toEqual([a.publicKey.kid, b.publicKey.kid].sort())
    expect(second.pairs!.past![0].until).toBe(at(1 + KEEP_PAST_DAYS).toISOString())
  })

  it('off keeps the key accepted for 7 days; end drops the past at once', () => {
    const a = newKeyPair(at(0))
    const off = stopPair(startPair(learnPair(base, a, at(0)), at(0)), at(0))
    expect(off.pairs?.pair).toBeUndefined()
    expect(kids(off)).toEqual([a.publicKey.kid])
    const ended = endPastPairs(off, at(0))
    expect(ended.pairs).toBeUndefined()
    expect(kids(ended)).toEqual([])
  })

  it('forgets a past pair only once its last token has run out', () => {
    const a = newKeyPair(at(0))
    const off = stopPair(startPair(learnPair(base, a, at(0)), at(0)), at(0))
    expect(forgetPastPairs(off, at(KEEP_PAST_DAYS - 1))).toBeNull()
    const gone = forgetPastPairs(off, at(KEEP_PAST_DAYS + 1))
    expect(gone?.pairs).toBeUndefined()
  })

  it('refuses the steps that do not apply', () => {
    expect(() => startPair(base)).toThrow(SigningStepError)
    expect(() => stopPair(base)).toThrow(SigningStepError)
    expect(() => endPastPairs(base)).toThrow(SigningStepError)
    expect(() => stopPair(undefined)).toThrow(SigningStepError)
  })

  it('refuses a sixth accepted pair until the earlier ones end', () => {
    let s = base
    for (let i = 0; i < 5; i++)
      s = stopPair(startPair(learnPair(s, newKeyPair(at(i)), at(i)), at(i)), at(i))
    expect(s.pairs?.past?.length).toBe(5)
    expect(() => learnPair(s, newKeyPair(at(6)), at(6))).toThrow(/End them first|run out/)
  })
})
