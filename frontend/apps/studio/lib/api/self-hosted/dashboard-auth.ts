import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import { isSignedOut } from './login-guard'
import { keyFor } from './server-keys'
import { acceptedKeys } from './signing/state'
import { readSigning } from './signing/store'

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
 * The keys that sign sessions, the one for new ones first. They are derived from the dashboard
 * login, so changing the password signs everyone out, and from a secret of this server, so they
 * cannot be computed from the login alone.
 *
 * That secret was the default project's signing secret before Socket had a key of its own.
 * What was signed with it stays good, so an update signs nobody out, until that secret ends.
 */
function sessionKeys(): Buffer[] {
  const username = process.env.DASHBOARD_USERNAME
  const password = process.env.DASHBOARD_PASSWORD
  if (!username || !password) return []

  const firstSecret = process.env.AUTH_JWT_SECRET || 'socket-dashboard'
  const signing = readSigning('default')
  const firstEnded =
    !!signing && !acceptedKeys(signing).some((key) => safeEqual(key.secret, firstSecret))
  return [keyFor('dashboard-sessions'), firstEnded ? undefined : firstSecret]
    .filter((secret) => secret !== undefined)
    .map((secret) =>
      createHmac('sha256', secret)
        .update(`socket-dashboard-session:${username}:${password}`)
        .digest()
    )
}

const signsNow = (): Buffer | undefined => sessionKeys()[0]

const isSigned = (text: string, signature: string) =>
  sessionKeys().some((key) => safeEqual(signature, sign(key, text)))

const sign = (key: Buffer, payload: string) =>
  createHmac('sha256', key).update(payload).digest('base64url')

/** The id of the login from the server's settings, which owned every session before 0.10 */
const SERVER_LOGIN_ID = '00000000-0000-0000-0000-000000000001'

/**
 * Creates the value of the session cookie, or null when no dashboard login is configured.
 * `userId` is the person the session belongs to: without one, the server's own login.
 */
export function createDashboardSession(now = Date.now(), userId = SERVER_LOGIN_ID): string | null {
  const key = signsNow()
  if (!key) return null

  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(now / 1000) + DASHBOARD_SESSION_MAX_AGE_SECONDS,
      // In seconds like `exp`, but with the milliseconds kept: sessions are ended by time
      iat: now / 1000,
      uid: userId,
      // Makes every session different, so that signing one out leaves the others alone
      sid: randomBytes(12).toString('base64url'),
    })
  ).toString('base64url')
  return `v2.${payload}.${sign(key, `v2.${payload}`)}`
}

export type SessionIdentity = { userId: string; issuedAtMs: number; expiresAtMs: number }

/**
 * Whose session this is, when it is correctly signed. Sessions of the shared login of older
 * versions (`v1`) belong to the server's own login, so an update signs nobody out.
 */
export function dashboardSessionIdentity(
  session: string | null | undefined
): SessionIdentity | null {
  if (!session) return null

  const [version, payload, signature, ...rest] = session.split('.')
  if ((version !== 'v1' && version !== 'v2') || !payload || !signature || rest.length > 0) {
    return null
  }
  // Nothing but an encoded payload is ever checked against a signature here, so that a value
  // signed for another purpose (a ticket, the caller header) can never pass as a session
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return null
  // The signature of a `v2` session covers its version. Without that, a member could relabel
  // their own session as `v1` and be taken for the server's login.
  if (!isSigned(version === 'v1' ? payload : `v2.${payload}`, signature)) return null

  try {
    const { exp, iat, uid } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof exp !== 'number') return null
    if (version === 'v1') {
      return {
        userId: SERVER_LOGIN_ID,
        issuedAtMs: (exp - DASHBOARD_SESSION_MAX_AGE_SECONDS) * 1000,
        expiresAtMs: exp * 1000,
      }
    }
    if (typeof uid !== 'string' || !uid || typeof iat !== 'number') return null
    return { userId: uid, issuedAtMs: Math.round(iat * 1000), expiresAtMs: exp * 1000 }
  } catch {
    return null
  }
}

/** When a correctly signed session ends, in milliseconds, or null when it is not one of ours. */
export function dashboardSessionExpiry(session: string | null | undefined): number | null {
  return dashboardSessionIdentity(session)?.expiresAtMs ?? null
}

/** The identity of a session that is signed, has not run out and was not signed out. */
export function liveSessionIdentity(
  session: string | null | undefined,
  now = Date.now()
): SessionIdentity | null {
  const identity = dashboardSessionIdentity(session)
  if (!identity || identity.expiresAtMs <= now) return null
  // Signing out ends the session here, not only in the browser that asked
  return isSignedOut(session as string, now) ? null : identity
}

export function hasValidDashboardSession(
  session: string | null | undefined,
  now = Date.now()
): boolean {
  return liveSessionIdentity(session, now) !== null
}

export const TWO_STEP_TICKET_SECONDS = 5 * 60

/**
 * Proof that someone typed the right password and now owes the second step. It is handed to
 * the sign-in page, which sends it back with the code. It opens nothing by itself.
 */
export function createTwoStepTicket(userId: string, now = Date.now()): string | null {
  const key = signsNow()
  if (!key) return null
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(now / 1000) + TWO_STEP_TICKET_SECONDS, uid: userId })
  ).toString('base64url')
  return `t1.${payload}.${sign(key, `two-step:${payload}`)}`
}

export function readTwoStepTicket(ticket: unknown, now = Date.now()): string | null {
  if (typeof ticket !== 'string') return null
  const [version, payload, signature, ...rest] = ticket.split('.')
  if (version !== 't1' || !payload || !signature || rest.length > 0) return null
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return null
  if (!isSigned(`two-step:${payload}`, signature)) return null
  try {
    const { exp, uid } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof exp !== 'number' || exp * 1000 <= now || typeof uid !== 'string') return null
    return uid
  } catch {
    return null
  }
}

export const CALLER_HEADER = 'x-socket-caller'

/**
 * What the proxy tells the API routes about who is asking: the person's id, signed, so that a
 * request which did not pass the proxy cannot claim to be someone.
 */
export function callerHeaderValue(userId: string): string | null {
  const key = signsNow()
  if (!key) return null
  return `${userId}.${sign(key, `caller:${userId}`)}`
}

export function readCallerHeader(value: string | string[] | null | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value
  if (!text) return null
  const at = text.lastIndexOf('.')
  if (at <= 0) return null
  const userId = text.slice(0, at)
  return isSigned(`caller:${userId}`, text.slice(at + 1)) ? userId : null
}

/**
 * Routes that stay reachable without the dashboard login.
 *
 * Everything here is either harmless or authenticates the caller itself:
 * - the sign-in page and its two API routes, which is where the login is entered
 * - the three addresses of a company sign-in, before and after the visit to the provider
 * - the page and route of an invitation link, which check the code in the link
 * - `/mcp` checks for a service role key or an access token
 * - `/v1` (the management API) checks for an access token
 * - `/socket/v1` checks for a key of the project it is asked about
 * - the compute routes check the worker's node token
 * - the Auth service downloads the email templates, which are no secret
 */
const PUBLIC_ROUTES = [
  /^\/sign-in$/,
  /^\/_next\/data\/[^/]+\/sign-in\.json$/,
  // An invitation: the page that opens it, and the route that reads and accepts it. The long
  // random code in the address is what lets someone in, and wrong ones are counted.
  /^\/join$/,
  /^\/_next\/data\/[^/]+\/join\.json$/,
  /^\/api\/platform\/organizations\/[^/]+\/members\/invitations\/[0-9a-f]{48}$/,
  /^\/api\/self-hosted\/sign-(in|out)$/,
  // The company's own sign-in: whether there is one, the way to the provider, and the way back,
  // which checks the provider's answer. Setting it up (the base /company-sign-in route) is NOT
  // here: that needs an owner's login.
  /^\/api\/self-hosted\/company-sign-in\/(available|start|callback)$/,
  /^\/api\/self-hosted\/gateway-check$/, // asked by Kong, see volumes/api/kong.yml
  // The name and logo of whoever runs this server, which the sign-in page shows too
  /^\/api\/self-hosted\/brand\/[a-z.-]+$/,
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
  // The operator API checks for its own token, see operator/api.ts
  /^\/api\/operator\/[^?]+$/,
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
