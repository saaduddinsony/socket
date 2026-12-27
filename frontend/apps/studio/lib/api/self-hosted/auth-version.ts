import { currentStack } from './project-stack'

/**
 * Passkeys, custom providers and the addresses that company SSO and the OAuth server
 * publish need at least this version of the Auth service. A project with its own stack
 * keeps the version it was created with until its services are updated.
 */
export const NEWER_SIGN_IN_VERSION = '2.200.0'

export type AuthVersion = {
  /** What the project's Auth service says it runs, or null when it did not answer */
  version: string | null
  /** The version the newer sign-in options need */
  needed: string
  /** Whether this project's Auth has the newer sign-in options */
  newerSignIn: boolean
}

const toNumbers = (version: string) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  return match ? match.slice(1).map(Number) : undefined
}

/** True when `version` is `needed` or newer. A version that cannot be read is not. */
export function isAtLeast(version: string | null | undefined, needed: string) {
  const have = toNumbers(version ?? '')
  const want = toNumbers(needed)
  if (!have || !want) return false
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return have[i] > want[i]
  }
  return true
}

export async function getAuthVersion(): Promise<AuthVersion> {
  const stack = currentStack()
  let version: string | null = null
  try {
    const response = await fetch(`${stack.apiUrl}/auth/v1/health`, {
      headers: { apikey: stack.serviceKey },
      signal: AbortSignal.timeout(5000),
    })
    const body = response.ok ? await response.json().catch(() => null) : null
    if (typeof body?.version === 'string' && toNumbers(body.version)) version = body.version
  } catch {
    // An Auth service that is down has no version to report
  }
  return {
    version,
    needed: NEWER_SIGN_IN_VERSION,
    newerSignIn: isAtLeast(version, NEWER_SIGN_IN_VERSION),
  }
}
