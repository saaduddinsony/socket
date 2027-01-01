// Keeps app registration, which needs no login, from being hammered by one caller.
//
// Only registration is counted. The token and revoke addresses are not: what they accept is
// 160 random bits or more, so guessing is hopeless, and a count there could only be turned
// against real apps. Nothing here ever refuses a call because of what other callers did.

type Window = { count: number; startedAt: number }

const MAX_CALLERS = 20_000

const shared = globalThis as unknown as { __socketOAuthRate?: Map<string, Window> }
const windows = (shared.__socketOAuthRate ??= new Map())

/** True when this call is within the limit. Counts it either way. */
export function allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const current = windows.get(key)
  if (current && now - current.startedAt < windowMs) {
    current.count += 1
    return current.count <= limit
  }
  // Put at the end, so that the oldest windows are the first ones in the map
  windows.delete(key)
  windows.set(key, { count: 1, startedAt: now })
  // Too many callers to remember: forget the oldest ones, never the recent ones
  for (const name of windows.keys()) {
    if (windows.size <= MAX_CALLERS) break
    windows.delete(name)
  }
  return true
}

export const REGISTRATIONS_PER_HOUR = 10

/** Whether this caller may register one more app now. */
export const allowRegistration = (caller: string, now = Date.now()) =>
  allow(`register:${caller}`, REGISTRATIONS_PER_HOUR, 60 * 60_000, now)

export const COMPANY_CALLBACK_FAILURES = 20
/**
 * The limit for everything arriving through one gateway or proxy address. It is higher, because
 * behind a reverse proxy many visitors share that one address.
 */
export const COMPANY_CALLBACK_FAILURES_PER_PEER = 60
const COMPANY_CALLBACK_WINDOW_MS = 60_000

type CallbackFailure = { count: number; firstAt: number }
const cbShared = globalThis as unknown as { __socketCompanyCallbackFailures?: Map<string, CallbackFailure> }
const callbackFailures = (cbShared.__socketCompanyCallbackFailures ??= new Map())

const cbKeys = ({ claimed, peer }: { claimed: string; peer: string }) =>
  [
    { key: `claimed:${claimed}`, limit: COMPANY_CALLBACK_FAILURES },
    { key: `peer:${peer}`, limit: COMPANY_CALLBACK_FAILURES_PER_PEER },
  ] as const

const cbCount = (key: string, now: number): number => {
  const entry = callbackFailures.get(key)
  if (!entry) return 0
  if (now - entry.firstAt > COMPANY_CALLBACK_WINDOW_MS) {
    callbackFailures.delete(key)
    return 0
  }
  return entry.count
}

/**
 * Whether this source has used up its failed company-sign-in callbacks for now. Counts nothing;
 * only failed callbacks that actually reached the provider are counted, by recordFailedCompanyCallback.
 * A real sign-in fails nothing, and a callback with no valid request cookie is turned away before it
 * reaches the provider and is never counted, so empty calls from a shared proxy cannot shut the team out.
 */
export const companyCallbackLockedOut = (
  addresses: { claimed: string; peer: string },
  now = Date.now()
): boolean => cbKeys(addresses).some(({ key, limit }) => cbCount(key, now) >= limit)

/** Counts one failed callback (a bad or replayed code) against both the claimed address and the peer. */
export function recordFailedCompanyCallback(
  addresses: { claimed: string; peer: string },
  now = Date.now()
): void {
  for (const { key } of cbKeys(addresses)) {
    callbackFailures.set(key, {
      count: cbCount(key, now) + 1,
      firstAt: callbackFailures.get(key)?.firstAt ?? now,
    })
  }
  if (callbackFailures.size > 20_000) {
    const oldest = [...callbackFailures.entries()].sort((a, b) => a[1].firstAt - b[1].firstAt)
    for (const [key] of oldest.slice(0, 10_000)) callbackFailures.delete(key)
  }
}

/** After a callback that signed someone in. Clears the claimed count; the shared peer is left alone. */
export function recordGoodCompanyCallback(addresses: { claimed: string; peer: string }): void {
  callbackFailures.delete(`claimed:${addresses.claimed}`)
}

/** For tests. */
export const resetCompanyCallbackLimit = () => callbackFailures.clear()

export const resetRateLimits = () => windows.clear()
