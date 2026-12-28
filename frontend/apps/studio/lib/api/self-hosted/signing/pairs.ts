// The public and private key a project can sign its sign-in tokens with, next to its secret.
//
// Only Auth has the private part. Every other service gets the public one, and so can anybody:
// other servers check a person's token with it without knowing a secret of the project, and
// apps that use the project as their login get the ID tokens of OpenID Connect.
//
// The API keys of a project, and the tokens its services make themselves, go on being signed
// with the secret (state.ts). Tokens of both kinds work next to each other, so nobody is signed
// out when a project starts or stops using a pair.
//
//   next    the services learn it, nothing is signed with it yet
//   pair    signs the tokens of people
//   past    signs nothing any more; its tokens are accepted until the last one has run out
//
// Pure, like state.ts.

import crypto from 'node:crypto'

import { type Signing, SigningStepError } from './state'

export type PublicJwk = {
  kty: 'EC'
  crv: 'P-256'
  alg: 'ES256'
  use: 'sig'
  kid: string
  x: string
  y: string
}

export type KeyPair = { publicKey: PublicJwk; privatePart: string; createdAt: string }
export type PastPair = { publicKey: PublicJwk; until: string }

/** Part of `Signing` */
export type Pairs = { next?: KeyPair; pair?: KeyPair; past?: PastPair[] }

/** The longest a sign-in token can live, which is a week in the settings of Auth */
export const KEEP_PAST_DAYS = 7
const MOST_PAST = 5
const DAY = 24 * 60 * 60 * 1000

/**
 * Every name starts like this, and no key of somebody else may: the check for third-party
 * providers knows the project's own tokens by it (third-party-auth.sql.ts).
 */
export const OWN_KEY_PREFIX = 'socket-'

export function newKeyPair(now = new Date()): KeyPair {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y, d } = privateKey.export({ format: 'jwk' })
  const kid = `${OWN_KEY_PREFIX}pair-${crypto.randomBytes(6).toString('hex')}`
  return {
    publicKey: { kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid, x: x!, y: y! },
    privatePart: d!,
    createdAt: now.toISOString(),
  }
}

/** A token of the pair, as Auth makes them. */
export function signWithPair(claims: Record<string, unknown>, { publicKey, privatePart }: KeyPair) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const head = `${encode({ alg: 'ES256', typ: 'JWT', kid: publicKey.kid })}.${encode(claims)}`
  const { kty, crv, x, y } = publicKey
  const key = crypto.createPrivateKey({ key: { kty, crv, x, y, d: privatePart }, format: 'jwk' })
  const signature = crypto.sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' })
  return `${head}.${signature.toString('base64url')}`
}

const pairsOf = (signing: Signing): Pairs => signing.pairs ?? {}

function withPairs(signing: Signing, pairs: Pairs, now: Date): Signing {
  const { pairs: _, ...rest } = signing
  const kept: Pairs = {
    ...(pairs.next ? { next: pairs.next } : {}),
    ...(pairs.pair ? { pair: pairs.pair } : {}),
    ...(pairs.past?.length ? { past: pairs.past } : {}),
  }
  return {
    ...rest,
    ...(Object.keys(kept).length ? { pairs: kept } : {}),
    changedAt: now.toISOString(),
  }
}

const retired = (pair: KeyPair | undefined, now: Date): PastPair[] =>
  pair
    ? [
        {
          publicKey: pair.publicKey,
          until: new Date(now.getTime() + KEEP_PAST_DAYS * DAY).toISOString(),
        },
      ]
    : []

/** First every service learns the public key... */
export function learnPair(signing: Signing, next: KeyPair, now = new Date()): Signing {
  const { pair, past = [] } = pairsOf(signing)
  if (past.length >= MOST_PAST) {
    throw new SigningStepError(
      'Several earlier key pairs are still accepted. End them first, or wait until they run out.'
    )
  }
  return withPairs(signing, { next, pair, past }, now)
}

/** ...and only then Auth signs with it. */
export function startPair(signing: Signing, now = new Date()): Signing {
  const { next, pair, past = [] } = pairsOf(signing)
  if (!next) throw new SigningStepError('There is no new key pair to sign with.')
  return withPairs(signing, { pair: next, past: [...past, ...retired(pair, now)] }, now)
}

/** Auth signs with the secret again. */
export function stopPair(signing: Signing | undefined, now = new Date()): Signing {
  const { pair, past = [] } = signing ? pairsOf(signing) : {}
  if (!signing || !pair) {
    throw new SigningStepError('This project signs its tokens with the secret already.')
  }
  return withPairs(signing, { past: [...past, ...retired(pair, now)] }, now)
}

/** The earlier pairs end at once, for a private key that got out. */
export function endPastPairs(signing: Signing | undefined, now = new Date()): Signing {
  const { pair, past = [] } = signing ? pairsOf(signing) : {}
  if (!signing || !past.length) {
    throw new SigningStepError('No earlier key pair is accepted any more.')
  }
  return withPairs(signing, { pair }, now)
}

/** The state without the pairs whose last token has run out, or null when nothing changes. */
export function forgetPastPairs(signing: Signing, now = new Date()): Signing | null {
  const { next, pair, past = [] } = pairsOf(signing)
  const left = past.filter(({ until }) => new Date(until).getTime() > now.getTime())
  return left.length === past.length ? null : withPairs(signing, { next, pair, past: left }, now)
}

/** The public keys whose tokens are accepted. */
export function acceptedPublicKeys(signing: Signing): PublicJwk[] {
  const { next, pair, past = [] } = pairsOf(signing)
  return [pair, next, ...past].flatMap((item) => (item ? [item.publicKey] : []))
}
