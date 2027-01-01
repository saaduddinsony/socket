import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  acceptedKeys,
  claimsOf,
  firstKeyName,
  forgetRetired,
  goBack,
  keyList,
  keyListForAuth,
  newSigningKey,
  plainSecret,
  prepare,
  retire,
  signingForHelper,
  SigningStepError,
  signToken,
  switchOver,
} from './state'

const FIRST = 'the-first-secret-of-the-project-0123'
const first = {
  kid: firstKeyName('abcdef'),
  secret: FIRST,
  anonKey: signToken({ iss: 'supabase', ref: 'abcdef', role: 'anon', iat: 1, exp: 2 }, FIRST),
  serviceKey: signToken({ iss: 'supabase', role: 'service_role', iat: 1, exp: 2 }, FIRST),
  createdAt: '',
}
const DAY = 24 * 60 * 60 * 1000
const start = new Date('2027-01-01T00:00:00Z')
const later = (days: number) => new Date(start.getTime() + days * DAY)

const next = newSigningKey(first, start)
const prepared = prepare({ current: first }, next, start)
const switched = switchOver(prepared, later(1))
const settled = retire(switched, later(2))

describe('a new signing key', () => {
  it('makes API keys that say the same as the ones in use, signed with its own secret', () => {
    const [head, body, signature] = next.anonKey.split('.')
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JWT',
      kid: next.kid,
    })
    expect(signature).toBe(
      crypto.createHmac('sha256', next.secret).update(`${head}.${body}`).digest('base64url')
    )
    expect(claimsOf(next.anonKey)).toMatchObject({ role: 'anon', ref: 'abcdef', iss: 'supabase' })
    expect(claimsOf(next.serviceKey).role).toBe('service_role')
    expect(claimsOf(next.anonKey).exp).toBeGreaterThan(later(3000).getTime() / 1000)
  })

  it('is a different one every time', () => {
    const other = newSigningKey(first, start)
    expect(other.secret).not.toBe(next.secret)
    expect(other.kid).not.toBe(next.kid)
  })
})

describe('the steps', () => {
  it('accept the new key before anything is signed with it', () => {
    expect(prepared.current).toEqual(first)
    expect(acceptedKeys(prepared)).toEqual([first, next])
  })

  it('sign with the new key and still accept the old one', () => {
    expect(switched.current).toEqual(next)
    expect(acceptedKeys(switched)).toEqual([first, next])
  })

  it('end the old key', () => {
    expect(acceptedKeys(settled)).toEqual([next])
    expect(settled.retired).toMatchObject({ secret: FIRST, retiredAt: later(2).toISOString() })
  })

  it('check tokens without a name with the older key, whichever signs', () => {
    expect(plainSecret(prepared)).toBe(FIRST)
    expect(plainSecret(switched)).toBe(FIRST)
    expect(plainSecret(settled)).toBe(next.secret)
  })

  it('come one after the other', () => {
    expect(() => prepare(prepared, next)).toThrow(SigningStepError)
    expect(() => prepare(switched, next)).toThrow(SigningStepError)
    expect(() => switchOver(undefined)).toThrow(SigningStepError)
    expect(() => switchOver(switched)).toThrow(SigningStepError)
    expect(() => retire(prepared)).toThrow(SigningStepError)
    expect(() => retire(undefined)).toThrow(SigningStepError)
  })

  it('can be taken for a second replacement', () => {
    const third = newSigningKey(next, later(3))
    const again = prepare(settled, third, later(3))
    expect(acceptedKeys(again)).toEqual([next, third])
    // The one that ended before does not come along
    expect(JSON.stringify(again)).not.toContain(FIRST)
  })
})

describe('undo', () => {
  it('drops a key that was only prepared', () => {
    expect(goBack(prepared, later(1))).toEqual({
      step: 'settled',
      current: first,
      changedAt: later(1).toISOString(),
    })
  })

  it('signs with the old key again', () => {
    expect(goBack(switched, later(2))).toMatchObject({
      step: 'prepared',
      current: first,
      other: next,
    })
  })

  it('accepts a key that ended again, for 7 days', () => {
    const back = goBack(settled, later(8))
    expect(back).toMatchObject({ step: 'switched', current: next, other: first })
    expect(back.other).not.toHaveProperty('retiredAt')
    expect(() => goBack(settled, later(10))).toThrow(SigningStepError)
    expect(() => goBack(undefined)).toThrow(SigningStepError)
  })

  it('erases a key that ended after 7 days', () => {
    expect(forgetRetired(settled, later(8))).toBeNull()
    const forgotten = forgetRetired(settled, later(10))
    expect(JSON.stringify(forgotten)).not.toContain(FIRST)
    expect(forgotten).toMatchObject({ step: 'settled', current: next })
    expect(forgetRetired(forgotten!, later(20))).toBeNull()
  })
})

describe('what services are given', () => {
  it('marks the key that signs, for Auth', () => {
    const uses = (signing: typeof prepared) =>
      keyListForAuth(signing).map((key) => [key.kid, key.key_ops])
    expect(uses(prepared)).toEqual([
      [first.kid, ['sign', 'verify']],
      [next.kid, ['verify']],
    ])
    expect(uses(switched)).toEqual([
      [first.kid, ['verify']],
      [next.kid, ['sign', 'verify']],
    ])
    expect(keyList(settled)).toEqual([
      expect.objectContaining({ kid: next.kid, k: Buffer.from(next.secret).toString('base64url') }),
    ])
  })

  it('never holds a key that ended', () => {
    expect(JSON.stringify(signingForHelper(settled))).not.toContain(first.serviceKey)
    expect(JSON.stringify(signingForHelper(settled))).not.toContain(FIRST)
    expect(signingForHelper(undefined)).toBeUndefined()
  })
})
