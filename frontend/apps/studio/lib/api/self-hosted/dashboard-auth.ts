import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Compares two secrets without leaking their contents or length through timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(a), digest(b))
}

/**
 * True when both dashboard credentials are configured, i.e. Studio enforces the
 * dashboard login itself instead of relying on Kong alone.
 */
export function isDashboardAuthEnabled(): boolean {
  return Boolean(process.env.DASHBOARD_USERNAME && process.env.DASHBOARD_PASSWORD)
}

/**
 * Checks an `Authorization: Basic ...` header against DASHBOARD_USERNAME / DASHBOARD_PASSWORD.
 */
export function hasValidDashboardCredentials(authorization: string | null | undefined): boolean {
  const username = process.env.DASHBOARD_USERNAME
  const password = process.env.DASHBOARD_PASSWORD
  if (!username || !password || !authorization) return false

  const match = /^Basic\s+(.+)$/i.exec(authorization)
  if (!match) return false

  return safeEqual(Buffer.from(match[1], 'base64').toString('utf8'), `${username}:${password}`)
}

/**
 * Routes that stay reachable without the dashboard login.
 *
 * Everything here is either harmless or authenticates the caller itself:
 * - `/mcp` checks for a service role key or a personal access token
 * - the compute routes check the worker's node token
 * - the Auth service downloads the email templates, which are no secret
 */
const PUBLIC_ROUTES = [
  /^\/mcp$/,
  /^\/api\/mcp$/,
  /^\/api\/get-utc-time$/, // container health check
  /^\/api\/v1\/projects\/[^/]+\/compute\/heartbeat$/,
  /^\/api\/v1\/projects\/[^/]+\/compute\/tasks\/[^/]+\/result$/,
  /^\/api\/platform\/auth\/[^/]+\/templates\/[^/]+$/,
  /^\/download\/socket-worker\.sh$/,
]

export function isPublicRoute(pathname: string): boolean {
  return PUBLIC_ROUTES.some((route) => route.test(pathname))
}

/**
 * OAuth discovery documents probed by MCP clients. Self-hosted Socket has no OAuth server for MCP,
 * and only a 404 tells clients that. A 401 makes them attempt a sign-in that can never succeed.
 */
export function isOAuthDiscoveryRoute(pathname: string): boolean {
  return /^\/\.well-known\/(oauth-protected-resource|oauth-authorization-server|openid-configuration)(\/|$)/.test(
    pathname
  )
}
