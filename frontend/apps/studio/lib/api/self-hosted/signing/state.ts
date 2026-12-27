// The secret a project signs its tokens with, and how one is replaced by another.
//
// Nobody is locked out by accident: a new key is first accepted next to the old one, then
// used, and the old one ends only when someone says so.
//
//   prepared   signs with the old key    accepts both
//   switched   signs with the new key    accepts both
//   settled    signs with one key        accepts that one
//
// A key has a name (`kid`) that its tokens carry, so a service knows which of two to check a
// token with. Tokens from before the first replacement have no name. Services check those
// with their plain secret, which is therefore always the older one of the accepted keys.
//
// Pure: signing/store.ts keeps the state and signing/services.ts puts it to work.

import crypto from 'node:crypto'

export type SigningKey = {
  /** The name of the key, in the header of every token it signs */
  kid: string
  secret: string
  /** The first two API keys of the project: tokens signed with this secret */
  anonKey: string
  serviceKey: string
  createdAt: string
}

export type SigningStep = 'prepared' | 'switched' | 'settled'

export type Signing = {
  step: SigningStep
  /** Signs new tokens */
  current: SigningKey
  /** Also accepted: the next key while prepared, the one before while switched */
  other?: SigningKey
  /** No longer accepted, and kept for a while in case an app was forgotten */
  retired?: SigningKey & { retiredAt: string }
  changedAt: string
}

/** How long the last key can be accepted again after it was retired */
export const KEEP_RETIRED_DAYS = 7
const DAY = 24 * 60 * 60 * 1000

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

export function signToken(claims: Record<string, unknown>, secret: string, kid?: string): string {
  const head = `${encode({ alg: 'HS256', typ: 'JWT', ...(kid ? { kid } : {}) })}.${encode(claims)}`
  return `${head}.${crypto.createHmac('sha256', secret).update(head).digest('base64url')}`
}

/** What a token says, without looking at its signature. */
export function claimsOf(token: string): Record<string, unknown> {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
    return claims && typeof claims === 'object' ? claims : {}
  } catch {
    return {}
  }
}

const TEN_YEARS = 10 * 365 * 24 * 60 * 60

/** A new secret, with two API keys that say the same as the ones in use. */
export function newSigningKey(
  current: Pick<SigningKey, 'anonKey' | 'serviceKey'>,
  now = new Date()
): SigningKey {
  const secret = crypto.randomBytes(32).toString('hex')
  const kid = `socket-${crypto.randomBytes(6).toString('hex')}`
  const iat = Math.floor(now.getTime() / 1000)
  const key = (role: string, old: string) =>
    signToken({ iss: 'supabase', ...claimsOf(old), role, iat, exp: iat + TEN_YEARS }, secret, kid)
  return {
    kid,
    secret,
    anonKey: key('anon', current.anonKey),
    serviceKey: key('service_role', current.serviceKey),
    createdAt: now.toISOString(),
  }
}

/** The name for the key a project started with. The same every time, and it tells nothing. */
export const firstKeyName = (ref: string) =>
  `socket-first-${crypto.createHash('sha256').update(ref).digest('hex').slice(0, 8)}`

/** Every accepted key, the older one first. */
export function acceptedKeys(signing: Signing): SigningKey[] {
  if (!signing.other) return [signing.current]
  return signing.step === 'prepared'
    ? [signing.current, signing.other]
    : [signing.other, signing.current]
}

/** The secret for tokens that name no key */
export const plainSecret = (signing: Signing) => acceptedKeys(signing)[0].secret

export class SigningStepError extends Error {}

const refuse = (message: string): never => {
  throw new SigningStepError(message)
}

const at = (now: Date) => now.toISOString()

/** Step 1: a new key is accepted next to the one in use. */
export function prepare(
  signing: Signing | { current: SigningKey },
  next: SigningKey,
  now = new Date()
): Signing {
  if ('step' in signing && signing.step !== 'settled') {
    refuse('A replacement of this secret is under way already. Finish it or undo it first.')
  }
  return { step: 'prepared', current: signing.current, other: next, changedAt: at(now) }
}

/** Step 2: new tokens are signed with the new key. */
export function switchOver(signing: Signing | undefined, now = new Date()): Signing {
  if (signing?.step !== 'prepared' || !signing.other) {
    return refuse('There is no new secret to switch to. Prepare one first.')
  }
  return { step: 'switched', current: signing.other, other: signing.current, changedAt: at(now) }
}

/** Step 3: the old key ends. */
export function retire(signing: Signing | undefined, now = new Date()): Signing {
  if (signing?.step !== 'switched' || !signing.other) {
    return refuse('The project does not sign with a new secret yet, so the old one cannot end.')
  }
  return {
    step: 'settled',
    current: signing.current,
    retired: { ...signing.other, retiredAt: at(now) },
    changedAt: at(now),
  }
}

/** One step back. From the end this accepts the retired key again, while it is kept. */
export function goBack(signing: Signing | undefined, now = new Date()): Signing {
  if (signing?.step === 'prepared') {
    return { step: 'settled', current: signing.current, changedAt: at(now) }
  }
  if (signing?.step === 'switched' && signing.other) {
    return { step: 'prepared', current: signing.other, other: signing.current, changedAt: at(now) }
  }
  if (signing?.step === 'settled' && signing.retired && !isForgotten(signing, now)) {
    const { retiredAt: _, ...other } = signing.retired
    return { step: 'switched', current: signing.current, other, changedAt: at(now) }
  }
  return refuse('There is nothing to undo.')
}

const isForgotten = ({ retired }: Signing, now: Date) =>
  !!retired && now.getTime() - new Date(retired.retiredAt).getTime() > KEEP_RETIRED_DAYS * DAY

/** The state without a retired key that has been kept long enough, or null when nothing changes. */
export function forgetRetired(signing: Signing, now = new Date()): Signing | null {
  if (!isForgotten(signing, now)) return null
  const { retired: _, ...rest } = signing
  return rest
}

export type Jwk = {
  kty: 'oct'
  alg: 'HS256'
  use: 'sig'
  kid: string
  k: string
  key_ops?: string[]
}

/** The accepted keys as services take them. `signs` marks the one that signs, for Auth. */
export function keyList(signing: Signing, { signs = false } = {}): Jwk[] {
  return acceptedKeys(signing).map((key) => ({
    kty: 'oct',
    alg: 'HS256',
    use: 'sig',
    kid: key.kid,
    k: Buffer.from(key.secret).toString('base64url'),
    ...(signs
      ? { key_ops: key.kid === signing.current.kid ? ['sign', 'verify'] : ['verify'] }
      : {}),
  }))
}

/** What the helper needs to know, see provisioner/signing.mjs. */
export function signingForHelper(signing: Signing | undefined) {
  if (!signing) return undefined
  const accepted = acceptedKeys(signing)
  return {
    secret: signing.current.secret,
    anonKey: signing.current.anonKey,
    serviceKey: signing.current.serviceKey,
    plainSecret: plainSecret(signing),
    acceptedSecrets: accepted.map((key) => key.secret),
    acceptedServiceKeys: accepted.map((key) => key.serviceKey),
    keys: keyList(signing),
  }
}

export type HelperSigning = NonNullable<ReturnType<typeof signingForHelper>>
