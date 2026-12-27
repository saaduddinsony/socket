/**
 * Slows down guessing of the dashboard password, and remembers which sessions were signed out.
 *
 * Both are kept in memory, shared by the proxy and the API routes of this server. Signed-out
 * sessions are also written to the database (see `signed-out-sessions.ts`), so that a restart
 * does not bring them back.
 */
import { createHash } from 'node:crypto'

export const MAX_FAILED_ATTEMPTS = 10
/**
 * The limit for everything that arrives through one gateway or proxy address. It is higher,
 * because behind a reverse proxy all visitors share that address.
 */
export const MAX_FAILED_ATTEMPTS_PER_PEER = 30
export const LOCK_WINDOW_MS = 15 * 60 * 1000

type Failures = { count: number; firstAt: number }

const shared = globalThis as unknown as {
  __socketLoginFailures?: Map<string, Failures>
  __socketSignedOut?: Map<string, number>
}
const failures = (shared.__socketLoginFailures ??= new Map())
const signedOut = (shared.__socketSignedOut ??= new Map())

export type CallerAddresses = { claimed: string; peer: string }

/**
 * Who is asking. `claimed` is the first address of X-Forwarded-For, which the caller can make up
 * when the gateway is reached directly. `peer` is the last one, added by the gateway itself:
 * the caller's real address, or the address of the reverse proxy in front of the gateway.
 */
export function callerAddresses(
  forwardedFor: string | string[] | null | undefined,
  remoteAddress?: string | null
): CallerAddresses {
  const parts = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? ''))
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  const fallback = remoteAddress || 'unknown'
  return {
    claimed: parts[0] || fallback,
    peer: parts[parts.length - 1] || fallback,
  }
}

const keysOf = ({ claimed, peer }: CallerAddresses) =>
  [
    { key: `claimed:${claimed}`, limit: MAX_FAILED_ATTEMPTS },
    { key: `peer:${peer}`, limit: MAX_FAILED_ATTEMPTS_PER_PEER },
  ] as const

function countOf(key: string, now: number): number {
  const entry = failures.get(key)
  if (!entry) return 0
  if (now - entry.firstAt > LOCK_WINDOW_MS) {
    failures.delete(key)
    return 0
  }
  return entry.count
}

/** True when this caller has used up its wrong guesses for now. Nothing it sends is checked. */
export function isLockedOut(addresses: CallerAddresses, now = Date.now()): boolean {
  return keysOf(addresses).some(({ key, limit }) => countOf(key, now) >= limit)
}

export function recordFailedLogin(addresses: CallerAddresses, now = Date.now()): void {
  for (const { key } of keysOf(addresses)) {
    const count = countOf(key, now)
    failures.set(key, {
      count: count + 1,
      firstAt: failures.get(key)?.firstAt ?? now,
    })
  }
  // Never let a flood of made-up addresses fill the memory. Dropping the oldest half keeps the
  // counts of whoever is guessing right now.
  if (failures.size > 20_000) {
    const oldest = [...failures.entries()].sort((a, b) => a[1].firstAt - b[1].firstAt)
    for (const [key] of oldest.slice(0, 10_000)) failures.delete(key)
  }
}

/** After a correct login. The shared gateway count is left alone: others may be guessing there. */
export function recordGoodLogin(addresses: CallerAddresses): void {
  failures.delete(`claimed:${addresses.claimed}`)
}

export type LoginCheck = 'ok' | 'wrong' | 'locked'

/** Checks a login someone sent, counting wrong ones. `isValid` is only called when not locked. */
export function guardedLogin(
  addresses: CallerAddresses,
  isValid: () => boolean,
  now = Date.now()
): LoginCheck {
  if (isLockedOut(addresses, now)) return 'locked'
  if (!isValid()) {
    recordFailedLogin(addresses, now)
    return 'wrong'
  }
  recordGoodLogin(addresses)
  return 'ok'
}

export const LOCKED_MESSAGE = 'Too many failed attempts. Try again in 15 minutes.'

/** The name a session is remembered under once it is signed out. Never the session itself. */
export function sessionFingerprint(session: string): string {
  return createHash('sha256').update(session).digest('hex')
}

export function markSignedOut(fingerprint: string, expiresAtMs: number): void {
  signedOut.set(fingerprint, expiresAtMs)
}

export function isSignedOut(session: string, now = Date.now()): boolean {
  const expiresAt = signedOut.get(sessionFingerprint(session))
  return expiresAt !== undefined && expiresAt > now
}

/** Replaces what is remembered with what the database holds, keeping newer local entries. */
export function mergeSignedOut(
  rows: { fingerprint: string; expiresAtMs: number }[],
  now = Date.now()
) {
  for (const [fingerprint, expiresAt] of signedOut) {
    if (expiresAt <= now) signedOut.delete(fingerprint)
  }
  for (const row of rows) {
    if (row.expiresAtMs > now) signedOut.set(row.fingerprint, row.expiresAtMs)
  }
}

/** For tests. */
export function resetLoginGuard(): void {
  failures.clear()
  signedOut.clear()
}
