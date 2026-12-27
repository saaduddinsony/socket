// The short-lived state of one company sign-in, carried in a signed cookie.
//
// When a sign-in starts, the server makes a random state, a nonce and a PKCE verifier, sends
// the browser to the provider, and keeps these in a cookie signed with the server's own key.
// On the way back the cookie is checked: the state must match what the provider returns, the
// whole thing has a short life, and the return path must be a local one. Without a matching
// cookie there is nothing to tie the answer to a sign-in this server started, so the callback
// is refused — which is what stops a forged or replayed callback.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** A different label from the session cookie, so one signature can never pass as the other. */
const PURPOSE = 'company-sign-in-request'
const MAX_AGE_SECONDS = 10 * 60

export type RequestState = {
  /** Checked against the `state` the provider returns. */
  state: string
  /** Put in the authorize request and checked inside the ID token. */
  nonce: string
  /** The PKCE verifier; its challenge goes in the authorize request. */
  verifier: string
  /** Where to send the browser once signed in. Always a local path. */
  returnTo: string
}

function key(): Buffer | null {
  const secret = process.env.AUTH_JWT_SECRET
  if (!secret) return null
  return createHmac('sha256', secret).update(PURPOSE).digest()
}

const sign = (k: Buffer, payload: string) => createHmac('sha256', k).update(payload).digest('base64url')

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

const base64url = (bytes: Buffer) => bytes.toString('base64url')

/** The S256 PKCE challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest())
}

/** Only a local path is allowed as a return address, so the callback cannot be an open redirect. */
export function safeReturnPath(input: unknown): string {
  if (typeof input !== 'string' || !input.startsWith('/') || input.startsWith('//')) return '/'
  // No scheme, no backslash tricks, no control characters.
  if (/[\\\x00-\x1f]/.test(input) || /^\/\\/.test(input)) return '/'
  return input
}

export type BegunRequest = {
  state: string
  nonce: string
  challenge: string
  /** The value to store in the cookie. */
  cookie: string
}

/** Begins a sign-in: fresh state, nonce and PKCE verifier, packed into a signed cookie. */
export function beginRequest(returnTo: unknown, now = Date.now()): BegunRequest | null {
  const k = key()
  if (!k) return null
  const state = base64url(randomBytes(24))
  const nonce = base64url(randomBytes(24))
  const verifier = base64url(randomBytes(32))
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(now / 1000) + MAX_AGE_SECONDS,
      state,
      nonce,
      verifier,
      returnTo: safeReturnPath(returnTo),
    })
  ).toString('base64url')
  return {
    state,
    nonce,
    challenge: pkceChallenge(verifier),
    cookie: `c1.${payload}.${sign(k, `c1.${payload}`)}`,
  }
}

/**
 * Reads the cookie on the way back and checks it against the state the provider returned.
 * Returns the stored request, or null when anything is wrong.
 */
export function readRequest(
  cookie: string | null | undefined,
  returnedState: unknown,
  now = Date.now()
): RequestState | null {
  const k = key()
  if (!k || !cookie) return null
  const [version, payload, signature, ...rest] = cookie.split('.')
  if (version !== 'c1' || !payload || !signature || rest.length > 0) return null
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return null
  if (!safeEqual(signature, sign(k, `c1.${payload}`))) return null

  let parsed: { exp?: unknown; state?: unknown; nonce?: unknown; verifier?: unknown; returnTo?: unknown }
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  const { exp, state, nonce, verifier, returnTo } = parsed
  if (typeof exp !== 'number' || now > exp * 1000) return null
  if (typeof state !== 'string' || typeof nonce !== 'string' || typeof verifier !== 'string') {
    return null
  }
  // The state the provider returned must match the one stored, and in constant time.
  if (typeof returnedState !== 'string' || !safeEqual(state, returnedState)) return null
  return { state, nonce, verifier, returnTo: safeReturnPath(returnTo) }
}
