// The addresses of "Sign in with Socket": where this server is reached from outside, and
// which MCP address (and so which project) a sign-in is for.

type HeaderValue = string | string[] | undefined
export type RequestHeaders = Record<string, HeaderValue>

const first = (value: HeaderValue) =>
  (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim() || undefined

const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/

const isLoopbackName = (hostname: string) =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'

function originOf(value: string | undefined): URL | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null
  } catch {
    return null
  }
}

/**
 * The address this server was reached at, without a path: `https://socket.example.com`.
 *
 * The configured public address (API_EXTERNAL_URL) is used whenever the request came in under
 * its name, because a gateway in front may not pass on whether the outside connection was
 * HTTPS. A request under another name (a domain pointed at the dashboard) is described by
 * what the proxy in front said about it. Setting SOCKET_SIGN_IN_URL fixes the address.
 */
export function publicOrigin(headers: RequestHeaders): string | null {
  // A server behind a cache or a proxy that passes on host headers it did not check can fix
  // its address: then nothing a caller sends decides where sign-in points
  const fixed = originOf(process.env.SOCKET_SIGN_IN_URL)
  if (fixed) return fixed.origin
  const host = (first(headers['x-forwarded-host']) ?? first(headers.host))?.toLowerCase()
  const configured = originOf(process.env.SUPABASE_PUBLIC_URL)
  if (configured && (!host || hostnameOf(host) === configured.hostname)) return configured.origin
  if (!host || !HOST.test(host)) return configured?.origin ?? null
  const proto = first(headers['x-forwarded-proto'])?.toLowerCase() === 'https' ? 'https' : 'http'
  try {
    return new URL(`${proto}://${host}`).origin
  } catch {
    return null
  }
}

function hostnameOf(host: string): string {
  try {
    return new URL(`http://${host}`).hostname
  } catch {
    return ''
  }
}

/**
 * Sign-in hands out tokens, so it only works over HTTPS. Plain HTTP is accepted on this
 * computer itself (localhost), for trying things out.
 */
export function isSecureOrigin(origin: string | null): origin is string {
  if (!origin) return false
  const url = new URL(origin)
  return url.protocol === 'https:' || isLoopbackName(url.hostname)
}

export const PROJECT_REF = /^[a-z0-9][a-z0-9_-]{0,62}$/

/** The path of a project's MCP address. The first project has the short one. */
export const mcpPathOf = (ref: string) => (ref === 'default' ? '/mcp' : `/projects/${ref}/mcp`)

/** The project an MCP path belongs to, or null when the path is not an MCP address. */
export function projectOfMcpPath(pathname: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (path === '/mcp') return 'default'
  const match = /^\/projects\/([^/]+)\/mcp$/.exec(path)
  if (match && PROJECT_REF.test(match[1]) && match[1] !== 'default') return match[1]
  return null
}

/**
 * Reads the `resource` of a sign-in request: the MCP address the app wants to use. It must be
 * an MCP address of this server. What follows a `?` (read_only, features) is not part of it.
 * Left out, it is the first project's address.
 */
export function parseResource(
  resource: string | undefined,
  origin: string
): { ref: string; resource: string } | null {
  if (resource === undefined || resource === '') {
    return { ref: 'default', resource: `${origin}/mcp` }
  }
  let url: URL
  try {
    url = new URL(resource)
  } catch {
    return null
  }
  if (url.origin !== origin || url.username || url.password) return null
  const ref = projectOfMcpPath(url.pathname)
  if (!ref) return null
  return { ref, resource: `${origin}${mcpPathOf(ref)}` }
}

export const SCOPE_READ = 'database:read'
export const SCOPE_WRITE = 'database:write'
/** Asked for by apps that want to stay connected. Every connection can, so it changes nothing. */
export const SCOPE_OFFLINE = 'offline_access'
export const SCOPES = [SCOPE_READ, SCOPE_WRITE] as const
export type Scope = (typeof SCOPES)[number]

/** What an app asked for, reduced to what exists. Reading is always part of it. */
export function parseScopes(scope: string | undefined): Scope[] {
  const asked = (scope ?? '').split(/\s+/).filter(Boolean)
  return asked.includes(SCOPE_WRITE) ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ]
}

export const ENDPOINTS = {
  authorize: '/oauth/authorize',
  token: '/api/mcp/oauth/token',
  register: '/api/mcp/oauth/register',
  revoke: '/api/mcp/oauth/revoke',
} as const

/** RFC 9728: what an MCP address tells an app about signing in. */
export function protectedResourceMetadata(origin: string, ref: string) {
  return {
    resource: `${origin}${mcpPathOf(ref)}`,
    authorization_servers: [origin],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Socket',
  }
}

/** Where the document above is served for a project. */
export const protectedResourceMetadataUrl = (origin: string, ref: string) =>
  `${origin}/.well-known/oauth-protected-resource${mcpPathOf(ref)}`

/** RFC 8414: how to sign in at this server. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}${ENDPOINTS.authorize}`,
    token_endpoint: `${origin}${ENDPOINTS.token}`,
    registration_endpoint: `${origin}${ENDPOINTS.register}`,
    revocation_endpoint: `${origin}${ENDPOINTS.revoke}`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    // Apps are public clients: they prove themselves with PKCE, not with a secret
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SCOPES, SCOPE_OFFLINE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  }
}
