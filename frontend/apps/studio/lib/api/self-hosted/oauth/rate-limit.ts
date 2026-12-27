// Keeps the addresses that need no login (token, register, revoke) from being hammered.
// Counted in memory per caller and for everyone together, in one-minute or longer windows.

type Window = { count: number; startedAt: number }

const shared = globalThis as unknown as { __socketOAuthRate?: Map<string, Window> }
const windows = (shared.__socketOAuthRate ??= new Map())

/** True when this call is within the limit. Counts it either way. */
export function allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const current = windows.get(key)
  if (!current || now - current.startedAt >= windowMs) {
    windows.set(key, { count: 1, startedAt: now })
    if (windows.size > 20_000) {
      for (const [name, entry] of windows) {
        if (now - entry.startedAt >= windowMs) windows.delete(name)
      }
      if (windows.size > 20_000) windows.clear()
    }
    return true
  }
  current.count += 1
  return current.count <= limit
}

export const LIMITS = {
  token: { perCaller: 60, everyone: 1200, windowMs: 60_000 },
  register: { perCaller: 10, everyone: 100, windowMs: 60 * 60_000 },
} as const

/** Checks both the caller's own count and the count of all callers. */
export function allowCall(kind: keyof typeof LIMITS, caller: string, now = Date.now()): boolean {
  const { perCaller, everyone, windowMs } = LIMITS[kind]
  const mine = allow(`${kind}:${caller}`, perCaller, windowMs, now)
  const all = allow(`${kind}:*`, everyone, windowMs, now)
  return mine && all
}

export const resetRateLimits = () => windows.clear()
