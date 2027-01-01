// Checking an ID token from a company's identity provider.
//
// The token comes from the provider over the back channel, but it is still checked in full here
// before anyone is signed in: the signature against the provider's own keys, the issuer and
// audience, the lifetime, and the nonce that ties it to the sign-in this server started. The
// algorithm is taken from the key that signed it, never from the token's own header alone, and
// "none" is refused outright, so a token cannot talk the server into skipping the signature.

import crypto from 'node:crypto'

/** One key from a provider's JWKS. Only what a check needs; other fields are ignored. */
export type Jwk = {
  kty?: string
  kid?: string
  alg?: string
  use?: string
  crv?: string
  n?: string
  e?: string
  x?: string
  y?: string
}

export type IdTokenClaims = {
  sub: string
  email?: string
  emailVerified: boolean
  /** Google's hosted-domain claim, when present. */
  hd?: string
  /** Microsoft's tenant claim, when present. */
  tid?: string
  /**
   * Microsoft's stable object id for the person, when present. Microsoft gives every app a
   * different `sub` for the same person, but `oid` stays, so a Microsoft login is bound by `oid`.
   */
  oid?: string
  /** The given and family names the provider sent, to show on the Team page and the waiting list. */
  given_name?: string
  family_name?: string
}

export class IdTokenError extends Error {}

/** The algorithms a key of each type may be used with. "none" and everything else is refused. */
const ALG_FOR_KTY: Record<string, { alg: string; hash: string; ec?: boolean }[]> = {
  RSA: [
    { alg: 'RS256', hash: 'sha256' },
    { alg: 'RS384', hash: 'sha384' },
    { alg: 'RS512', hash: 'sha512' },
  ],
  EC: [
    { alg: 'ES256', hash: 'sha256', ec: true },
    { alg: 'ES384', hash: 'sha384', ec: true },
    { alg: 'ES512', hash: 'sha512', ec: true },
  ],
}

function decodeSegment(segment: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new IdTokenError('The token is not base64url.')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
  } catch {
    throw new IdTokenError('The token is not JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new IdTokenError('The token is shaped wrong.')
  }
  return parsed as Record<string, unknown>
}

/** Picks the key that signed the token: by kid when the token names one, else the only key. */
function keyFor(jwks: Jwk[], kid: unknown): Jwk {
  if (typeof kid === 'string') {
    const match = jwks.find((key) => key.kid === kid)
    if (!match) throw new IdTokenError('No key of the provider matches the token.')
    return match
  }
  if (jwks.length === 1) return jwks[0]
  throw new IdTokenError('The token names no key and the provider offers several.')
}

function verifySignature(key: Jwk, headerAlg: unknown, signingInput: string, signature: Buffer) {
  if (typeof headerAlg !== 'string' || headerAlg === 'none') {
    throw new IdTokenError('The token asks for no signature or an unnamed algorithm.')
  }
  const kty = key.kty ?? ''
  const allowed = ALG_FOR_KTY[kty]
  if (!allowed) throw new IdTokenError(`The provider's key type ${kty || '(none)'} is not supported.`)
  // The algorithm comes from the key, and the header must agree with it. A key also carries an
  // optional alg of its own; honour it when it is there.
  const choice =
    allowed.find((entry) => entry.alg === headerAlg && (!key.alg || key.alg === headerAlg)) ?? null
  if (!choice) throw new IdTokenError(`The token's algorithm ${headerAlg} does not fit the key.`)

  let publicKey: crypto.KeyObject
  try {
    publicKey = crypto.createPublicKey({ key: key as crypto.JsonWebKey, format: 'jwk' })
  } catch {
    throw new IdTokenError('The provider offered a key that cannot be read.')
  }
  const data = Buffer.from(signingInput)
  const ok = choice.ec
    ? crypto.verify(choice.hash, data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
    : crypto.verify(choice.hash, data, publicKey, signature)
  if (!ok) throw new IdTokenError('The token signature does not check out.')
}

export type VerifyOptions = {
  issuer: string
  clientId: string
  jwks: Jwk[]
  nonce: string
  now?: number
  /** Seconds of slack for the clock difference between the two servers. */
  skewSeconds?: number
}

/**
 * Checks an ID token in full and returns its claims, or throws IdTokenError. The caller has
 * already discovered the issuer and holds the nonce it put in the request.
 */
export function verifyIdToken(idToken: string, options: VerifyOptions): IdTokenClaims {
  const { issuer, clientId, jwks, nonce } = options
  const now = Math.floor((options.now ?? Date.now()) / 1000)
  const skew = options.skewSeconds ?? 60

  const parts = idToken.split('.')
  if (parts.length !== 3) throw new IdTokenError('The token is not a three-part JWT.')
  const [headerSeg, payloadSeg, signatureSeg] = parts
  if (!/^[A-Za-z0-9_-]+$/.test(signatureSeg)) throw new IdTokenError('The signature is not base64url.')

  const header = decodeSegment(headerSeg)
  const claims = decodeSegment(payloadSeg)
  const signature = Buffer.from(signatureSeg, 'base64url')

  // The signature first: nothing in the payload is trusted until it holds.
  verifySignature(keyFor(jwks, header.kid), header.alg, `${headerSeg}.${payloadSeg}`, signature)

  // The issuer must be exactly the one discovered, so a token from elsewhere cannot pass.
  if (claims.iss !== issuer) throw new IdTokenError('The token is from a different issuer.')

  // The audience must name this client. It may be a string or a list.
  const audience = claims.aud
  const forUs = Array.isArray(audience) ? audience.includes(clientId) : audience === clientId
  if (!forUs) throw new IdTokenError('The token was not issued for this server.')
  // When several audiences are named, OpenID Connect requires the authorized party to be ours.
  if (Array.isArray(audience) && audience.length > 1 && claims.azp !== clientId) {
    throw new IdTokenError('The token was shared with other clients and not authorized for this one.')
  }

  if (typeof claims.exp !== 'number' || now > claims.exp + skew) {
    throw new IdTokenError('The token has expired.')
  }
  if (typeof claims.iat === 'number' && claims.iat > now + skew) {
    throw new IdTokenError('The token is dated in the future.')
  }
  if (typeof claims.nbf === 'number' && claims.nbf > now + skew) {
    throw new IdTokenError('The token is not valid yet.')
  }

  // The nonce ties the token to the sign-in this server started, so a replayed token is refused.
  if (typeof claims.nonce !== 'string' || claims.nonce !== nonce) {
    throw new IdTokenError('The token does not carry the nonce of this sign-in.')
  }

  if (typeof claims.sub !== 'string' || !claims.sub) {
    throw new IdTokenError('The token names no subject.')
  }

  // Providers send email_verified as a boolean or the string "true"; anything else is not verified.
  let emailVerified = claims.email_verified === true || claims.email_verified === 'true'
  // Microsoft Entra does not send email_verified. When the app registration turns on the optional
  // claim xms_edov, a true value means the email's domain is verified inside the user's tenant, which
  // is the same assurance. It is read only when the issuer is Microsoft's, so another provider cannot
  // send xms_edov to stand in for a verified address.
  if (!emailVerified && isMicrosoftIssuer(issuer)) {
    emailVerified = claims.xms_edov === true || claims.xms_edov === 'true'
  }

  return {
    sub: claims.sub,
    email: typeof claims.email === 'string' ? claims.email.toLowerCase() : undefined,
    emailVerified,
    hd: typeof claims.hd === 'string' ? claims.hd : undefined,
    tid: typeof claims.tid === 'string' ? claims.tid : undefined,
    oid: typeof claims.oid === 'string' ? claims.oid : undefined,
    given_name: typeof claims.given_name === 'string' ? claims.given_name : undefined,
    family_name: typeof claims.family_name === 'string' ? claims.family_name : undefined,
  }
}

/** True when the issuer is hosted on Microsoft's identity platform (any tenant path). */
export function isMicrosoftIssuer(issuer: string): boolean {
  try {
    return new URL(issuer).hostname.toLowerCase() === 'login.microsoftonline.com'
  } catch {
    return false
  }
}
