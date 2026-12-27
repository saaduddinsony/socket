// Which app is asking to sign in.
//
// An app names itself in one of three ways:
//   - by the HTTPS address of a document that describes it (a Client ID Metadata Document),
//     which is what Claude does;
//   - by an ID it got from registering itself here first (dynamic client registration),
//     which is what most other MCP clients do;
// and for the apps Socket knows, a copy of their document ships with Socket, so that a server
// that cannot reach the internet can still sign Claude in.
//
// None of this proves who wrote the app. What protects a sign-in is that the answer is only
// ever sent to an address the app declared, and that the consent page shows that address.

import crypto from 'node:crypto'

import { fetchPublicJson, FetchFailedError, UnsafeAddressError } from './safe-fetch'

export type ClientKind = 'known' | 'metadata' | 'registered'

export type OAuthClient = {
  id: string
  /** What the app calls itself. Shown as a claim, never as a fact. */
  name: string
  kind: ClientKind
  redirectUris: string[]
  /** The site the app's description was read from, for an app named by an address */
  host: string | null
}

export class InvalidClientError extends Error {}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
// Schemes that run code or read files in the browser instead of opening an app
const REFUSED_SCHEMES = [
  'javascript',
  'data',
  'vbscript',
  'file',
  'blob',
  'about',
  'ws',
  'wss',
  'ftp',
  'view-source',
  'filesystem',
  'chrome',
  'intent',
]

export const isLoopbackRedirect = (uri: string) => {
  try {
    const url = new URL(uri)
    return url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname)
  } catch {
    return false
  }
}

/**
 * Whether an app may declare this address to be sent back to: an HTTPS address, an address
 * on the person's own computer, or the app's own scheme (cursor://...).
 */
export function isAllowedRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 2000 || /[\s\x00-\x1f<>"\\]/.test(uri)) return false
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return false
  }
  if (url.hash || url.username || url.password) return false
  const scheme = url.protocol.slice(0, -1)
  if (scheme === 'https') return true
  if (scheme === 'http') return LOOPBACK_HOSTS.includes(url.hostname)
  return /^[a-z][a-z0-9+.-]{1,62}$/.test(scheme) && !REFUSED_SCHEMES.includes(scheme)
}

const withoutPort = (uri: string) => {
  const url = new URL(uri)
  url.port = ''
  return url.toString()
}

/**
 * Whether the address a sign-in asks to return to is one the app declared. Compared letter by
 * letter. The only exception: an app on the person's own computer listens on a port it cannot
 * know in advance, so for http://localhost and http://127.0.0.1 the port is not compared.
 */
export function redirectMatches(declared: readonly string[], presented: string): boolean {
  if (!isAllowedRedirectUri(presented)) return false
  if (declared.includes(presented)) return true
  if (!isLoopbackRedirect(presented)) return false
  return declared.some(
    (uri) => isLoopbackRedirect(uri) && withoutPort(uri) === withoutPort(presented)
  )
}

/** A name as an app gave it, made safe to show: one line, no control characters, not long. */
export function cleanClientName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const name = value
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return name || fallback
}

const plainName = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')

/**
 * True when an app that Socket cannot recognise calls itself like one it can ("Claude",
 * "claude code", "Claude Desktop"). Such a name is not shown: the consent page would read as
 * if the real app were asking.
 */
export function usesKnownName(name: string): boolean {
  const plain = plainName(name)
  return Object.values(KNOWN_CLIENTS).some(({ client_name }) =>
    plain.startsWith(plainName(client_name))
  )
}

/** Checks a Client ID Metadata Document that was read from `url`. */
export function clientFromMetadata(url: string, document: unknown, kind: ClientKind): OAuthClient {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw new InvalidClientError('The app description is not a JSON object')
  }
  const doc = document as Record<string, unknown>
  // The document must say the address it was read from: otherwise any page that lets
  // people upload JSON could be passed off as an app
  if (doc.client_id !== url) {
    throw new InvalidClientError('The app description names a different address than its own')
  }
  const method = doc.token_endpoint_auth_method
  if (method !== undefined && method !== 'none') {
    throw new InvalidClientError('The app asks for a kind of sign-in Socket does not offer')
  }
  const uris = doc.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20) {
    throw new InvalidClientError('The app description lists no return address')
  }
  if (!uris.every(isAllowedRedirectUri)) {
    throw new InvalidClientError('The app description lists a return address that is not allowed')
  }
  const host = new URL(url).hostname
  const claimed = cleanClientName(doc.client_name, host)
  const name = kind !== 'known' && usesKnownName(claimed) ? host : claimed
  return { id: url, name, kind, redirectUris: uris, host }
}

/**
 * Copies of the documents of apps Socket knows, read from their addresses on 2026-12-27. The
 * live document is preferred; these are used when it cannot be fetched, so that a server
 * without internet access can still sign Claude in.
 */
export const KNOWN_CLIENTS: Record<string, { client_name: string; redirect_uris: string[] }> = {
  'https://claude.ai/oauth/mcp-oauth-client-metadata': {
    client_name: 'Claude',
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
  },
  'https://claude.ai/oauth/claude-code-client-metadata': {
    client_name: 'Claude Code',
    redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
  },
}

type Cached = { at: number; client?: OAuthClient; error?: string }
const shared = globalThis as unknown as { __socketOAuthClientCache?: Map<string, Cached> }
const cache = (shared.__socketOAuthClientCache ??= new Map())
const FRESH_MS = 60 * 60 * 1000
const FAILED_MS = 60 * 1000

export const isMetadataClientId = (clientId: string) => /^https:\/\//i.test(clientId)

export type MetadataFetcher = (url: string) => Promise<unknown>

/** The app behind an address. Fetched at most once an hour. */
export async function resolveMetadataClient(
  clientId: string,
  fetcher: MetadataFetcher = fetchPublicJson,
  now = Date.now()
): Promise<OAuthClient> {
  if (clientId.length > 500) throw new InvalidClientError('The app ID is too long')
  let url: URL
  try {
    url = new URL(clientId)
  } catch {
    throw new InvalidClientError('The app ID is not an address')
  }
  // An address without a path would let a whole site stand for one app
  if (url.pathname === '/' || url.pathname === '') {
    throw new InvalidClientError('The app ID must be the address of a document, not of a site')
  }
  if (url.pathname.split('/').some((part) => part === '.' || part === '..')) {
    throw new InvalidClientError('The app ID is not a plain address')
  }

  const cached = cache.get(clientId)
  if (cached?.client && now - cached.at < FRESH_MS) return cached.client
  if (cached?.error && now - cached.at < FAILED_MS) throw new InvalidClientError(cached.error)

  const known = KNOWN_CLIENTS[clientId]
  try {
    const client = clientFromMetadata(
      clientId,
      await fetcher(clientId),
      known ? 'known' : 'metadata'
    )
    remember(clientId, { at: now, client })
    return client
  } catch (error) {
    if (known) {
      // Not remembered for long, so the live document is tried again soon
      const client = clientFromMetadata(clientId, { client_id: clientId, ...known }, 'known')
      remember(clientId, { at: now - FRESH_MS + FAILED_MS, client })
      return client
    }
    const reason =
      error instanceof UnsafeAddressError || error instanceof FetchFailedError
        ? `The app description at ${url.hostname} could not be read. ${error.message}.`
        : error instanceof InvalidClientError
          ? error.message
          : `The app description at ${url.hostname} could not be read`
    remember(clientId, { at: now, error: reason })
    throw new InvalidClientError(reason)
  }
}

function remember(clientId: string, entry: Cached) {
  cache.set(clientId, entry)
  if (cache.size > 200) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const [key] of oldest.slice(0, 100)) cache.delete(key)
  }
}

export const clearClientCache = () => cache.clear()

export const REGISTERED_CLIENT_ID = /^sock_[a-f0-9]{32}$/
export const newRegisteredClientId = () => `sock_${crypto.randomBytes(16).toString('hex')}`

/** Checks what an app sent to register itself and returns what is stored. */
export function normalizeRegistration(body: unknown): { name: string; redirectUris: string[] } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidClientError('Send a JSON object')
  }
  const input = body as Record<string, unknown>
  const uris = input.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    throw new InvalidClientError('redirect_uris must list between 1 and 10 addresses')
  }
  if (!uris.every(isAllowedRedirectUri)) {
    throw new InvalidClientError(
      'Every redirect_uri must be an https address, an http://localhost address or an app scheme'
    )
  }
  const method = input.token_endpoint_auth_method
  if (method !== undefined && method !== 'none') {
    throw new InvalidClientError('Only token_endpoint_auth_method "none" is offered')
  }
  const grants = input.grant_types
  if (
    grants !== undefined &&
    (!Array.isArray(grants) ||
      !grants.every((grant) => grant === 'authorization_code' || grant === 'refresh_token'))
  ) {
    throw new InvalidClientError('Only authorization_code and refresh_token are offered')
  }
  // A registered app is never a recognised one, so it cannot carry the name of one. It is
  // not refused, because older versions of real apps register themselves under their name.
  const claimed = cleanClientName(input.client_name, 'An app')
  const name = usesKnownName(claimed) ? 'An app' : claimed
  return { name, redirectUris: [...new Set(uris)] }
}
