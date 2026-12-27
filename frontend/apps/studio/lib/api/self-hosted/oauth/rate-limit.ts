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

export const resetRateLimits = () => windows.clear()
