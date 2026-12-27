import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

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

/** Checks a username and password typed into the sign-in page. */
export function isValidDashboardLogin(username: unknown, password: unknown): boolean {
  const expectedUsername = process.env.DASHBOARD_USERNAME
  const expectedPassword = process.env.DASHBOARD_PASSWORD
  if (!expectedUsername || !expectedPassword) return false
  if (typeof username !== 'string' || typeof password !== 'string') return false

  // Compare both in every case, so the time taken does not reveal which one was wrong
  const usernameMatches = safeEqual(username, expectedUsername)
  const passwordMatches = safeEqual(password, expectedPassword)
  return usernameMatches && passwordMatches
}

export const DASHBOARD_SESSION_COOKIE = 'socket_session'
export const DASHBOARD_SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60

/**
 * The key that signs sessions. It is derived from the dashboard login, so changing the password
 * signs everyone out, and from the JWT secret, so it cannot be computed from the login alone.
 */
function sessionKey(): Buffer | null {
  const username = process.env.DASHBOARD_USERNAME
  const password = process.env.DASHBOARD_PASSWORD
  if (!username || !password) return null

  return createHmac('sha256', process.env.AUTH_JWT_SECRET || 'socket-dashboard')
    .update(`socket-dashboard-session:${username}:${password}`)
    .digest()
}

const sign = (key: Buffer, payload: string) =>
  createHmac('sha256', key).update(payload).digest('base64url')

/** Creates the value of the session cookie, or null when no dashboard login is configured. */
export function createDashboardSession(now = Date.now()): string | null {
  const key = sessionKey()
  if (!key) return null

  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(now / 1000) + DASHBOARD_SESSION_MAX_AGE_SECONDS })
  ).toString('base64url')
  return `v1.${payload}.${sign(key, payload)}`
}

export function hasValidDashboardSession(
  session: string | null | undefined,
  now = Date.now()
): boolean {
  const key = sessionKey()
  if (!key || !session) return false

  const [version, payload, signature, ...rest] = session.split('.')
  if (version !== 'v1' || !payload || !signature || rest.length > 0) return false
  if (!safeEqual(signature, sign(key, payload))) return false

  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof exp === 'number' && exp * 1000 > now
  } catch {
    return false
  }
}

/**
 * Routes that stay reachable without the dashboard login.
 *
 * Everything here is either harmless or authenticates the caller itself:
 * - the sign-in page and its two API routes, which is where the login is entered
 * - `/mcp` checks for a service role key or an access token
 * - `/v1` (the management API) checks for an access token
 * - `/socket/v1` checks for a key of the project it is asked about
 * - the compute routes check the worker's node token
 * - the Auth service downloads the email templates, which are no secret
 */
const PUBLIC_ROUTES = [
  /^\/sign-in$/,
  /^\/_next\/data\/[^/]+\/sign-in\.json$/,
  /^\/api\/self-hosted\/sign-(in|out)$/,
  /^\/api\/self-hosted\/gateway-check$/, // asked by Kong, see volumes/api/kong.yml
  // Icons and images the sign-in page shows
  /^\/(favicon|img)\/[^?]+\.(png|svg|ico|webp)$/,
  /^\/[a-z0-9-]+\.(png|ico|svg)$/,
  // The code editor's files, which every page preloads
  /^\/monaco-editor\/[^?]+\.(js|css|ttf|map)$/,
  /^\/mcp$/,
  /^\/api\/mcp$/,
  /^\/projects\/[^/]+\/mcp$/,
  // The management API checks for an access token
  /^\/(api\/management\/)?v1\/[^?]+$/,
  // The capabilities document and the admin API check the project's own keys
  /^\/(projects\/[^/]+\/)?socket\/v1\/[^?]+$/,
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
