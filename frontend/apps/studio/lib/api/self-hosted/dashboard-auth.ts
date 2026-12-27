import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import { isSignedOut } from './login-guard'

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
    JSON.stringify({
      exp: Math.floor(now / 1000) + DASHBOARD_SESSION_MAX_AGE_SECONDS,
      // Makes every session different, so that signing one out leaves the others alone
      sid: randomBytes(12).toString('base64url'),
    })
  ).toString('base64url')
  return `v1.${payload}.${sign(key, payload)}`
}

/** When a correctly signed session ends, in milliseconds, or null when it is not one of ours. */
export function dashboardSessionExpiry(session: string | null | undefined): number | null {
  const key = sessionKey()
  if (!key || !session) return null

  const [version, payload, signature, ...rest] = session.split('.')
  if (version !== 'v1' || !payload || !signature || rest.length > 0) return null
  if (!safeEqual(signature, sign(key, payload))) return null

  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof exp === 'number' ? exp * 1000 : null
  } catch {
    return null
  }
}

export function hasValidDashboardSession(
  session: string | null | undefined,
  now = Date.now()
): boolean {
  const expiresAt = dashboardSessionExpiry(session)
  if (expiresAt === null || expiresAt <= now) return false
  // Signing out ends the session here, not only in the browser that asked
  return !isSignedOut(session as string, now)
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
  // "Sign in with Socket": what an app reads and calls before it holds a token. The consent
  // page and its API (/oauth/authorize, /api/self-hosted/oauth) are NOT here: they need the login.
  /^\/\.well-known\/oauth-(protected-resource|authorization-server)(\/[^?]*)?$/,
  /^\/api\/mcp\/oauth\/(token|register|revoke|protected-resource|authorization-server)$/,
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
 * A discovery document MCP clients probe for that Socket does not have: it is no OpenID
 * provider. Only a 404 tells clients that. A 401 would make them attempt a sign-in there
 * that can never succeed. (The two OAuth documents exist: see lib/api/self-hosted/oauth.)
 */
export function isOAuthDiscoveryRoute(pathname: string): boolean {
  return /^\/\.well-known\/openid-configuration(\/|$)/.test(pathname)
}

/**
 * True when a request that changes something was sent by a page of another site.
 *
 * The session cookie is sent along by the browser, also when another site of the same domain
 * (an app next to the dashboard, a file opened from Storage) submits a form here. Browsers say
 * where such a request comes from, and only the dashboard's own pages may send one. Scripts and
 * command-line tools send neither header and are not affected.
 */
export function isForeignWrite(request: {
  method: string
  origin: string | null | undefined
  fetchSite: string | null | undefined
  hosts: (string | null | undefined)[]
}): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) return false

  const fetchSite = request.fetchSite?.toLowerCase()
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') return true

  if (!request.origin) return false
  let originHost: string
  try {
    originHost = new URL(request.origin).hostname.toLowerCase()
  } catch {
    // "null" and anything else that is not an address: a sandboxed or hidden origin
    return true
  }
  // Names only: the gateway passes the name on without its port
  const hosts = request.hosts
    .flatMap((host) => (host ?? '').split(','))
    .map((host) => hostnameOf(host.trim().toLowerCase()))
    .filter(Boolean)
  return !hosts.includes(originHost)
}

function hostnameOf(host: string): string {
  if (!host) return ''
  try {
    return new URL(`http://${host}`).hostname
  } catch {
    return ''
  }
}

/** The headers `isForeignWrite` reads, from a request of either kind. */
export function writeSourceOf(
  method: string | undefined,
  header: (name: string) => string | null | undefined
) {
  return {
    method: method ?? 'GET',
    origin: header('origin'),
    fetchSite: header('sec-fetch-site'),
    hosts: [header('x-forwarded-host'), header('host')],
  }
}

export const FOREIGN_WRITE_MESSAGE = 'This request did not come from the dashboard itself'
