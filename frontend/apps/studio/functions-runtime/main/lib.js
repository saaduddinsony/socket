// The parts of the functions runtime that need no runtime: routing, token checks and
// the layout of a function's files. Kept apart so that they can be tested with Node.
//
// This folder runs inside supabase/edge-runtime, not inside Studio. Studio's image only
// carries it, see README.md.

export const SLUG_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/

/** Names a function may not set, because the runtime sets them */
export const RESERVED_ENV = /^(SUPABASE_|SOCKET_|SB_|DENO_)/

/**
 * `/hello/world?x=1` is function `hello`. Kong has already removed `/functions/v1`.
 * @returns {{slug: string} | null}
 */
export function routeOf(pathname) {
  const [, first = ''] = pathname.split('/')
  let slug
  try {
    slug = decodeURIComponent(first)
  } catch {
    return null
  }
  return SLUG_PATTERN.test(slug) ? { slug } : null
}

/** A file path inside a function: relative, no `..`, no odd characters */
export function isSafeFilePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 200) return false
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false
  return path
    .split('/')
    .every((part) => /^[A-Za-z0-9._@+-]+$/.test(part) && part !== '.' && part !== '..')
}

const encoder = new TextEncoder()

function fromBase64Url(text) {
  const padded = text
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(text.length / 4) * 4, '=')
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0))
}

export class TokenError extends Error {}
class WrongKeyError extends TokenError {}

/**
 * Checks an HS256 token against the project's secret and its expiry.
 * @returns {Promise<Record<string, unknown>>} the token's claims
 */
export async function verifyToken(token, secret, now = Date.now()) {
  const parts = typeof token === 'string' ? token.split('.') : []
  if (parts.length !== 3) throw new TokenError('The token is not a JWT')
  let header, claims, signature
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])))
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])))
    signature = fromBase64Url(parts[2])
  } catch {
    throw new TokenError('The token is not a JWT')
  }
  // Only the algorithm the project signs with. "none" and public-key algorithms are refused.
  if (header?.alg !== 'HS256') throw new TokenError('The token is not signed with HS256')
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  )
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    encoder.encode(`${parts[0]}.${parts[1]}`)
  )
  if (!valid) throw new WrongKeyError('The token was not signed by this project')
  if (typeof claims?.exp === 'number' && claims.exp * 1000 <= now) {
    throw new TokenError('The token has expired')
  }
  if (typeof claims?.nbf === 'number' && claims.nbf * 1000 > now + 30_000) {
    throw new TokenError('The token is not valid yet')
  }
  return claims
}

/**
 * The keys to work with. The container's own are the ones the project was made with. Once its
 * signing secret was replaced, a file (the first project) or another setting says more.
 * @param {{anonKey: string, serviceKey: string, jwtSecret: string, otherSecrets?: string}} own
 * @param {string | null} file  the text of the file, when there is one
 * @returns {{anonKey: string, serviceKey: string, jwtSecrets: string[]}}
 */
export function keysFrom(own, file) {
  if (file) {
    const { anonKey, serviceKey, acceptedSecrets } = JSON.parse(file)
    const isText = (value) => typeof value === 'string' && value.length > 0
    if (!isText(anonKey) || !isText(serviceKey) || !Array.isArray(acceptedSecrets)) {
      throw new Error('The file with the keys of the project is damaged')
    }
    if (acceptedSecrets.length === 0 || !acceptedSecrets.every(isText)) {
      throw new Error('The file with the keys of the project is damaged')
    }
    return { anonKey, serviceKey, jwtSecrets: acceptedSecrets }
  }
  return {
    anonKey: own.anonKey,
    serviceKey: own.serviceKey,
    jwtSecrets: [own.jwtSecret, ...(own.otherSecrets ? JSON.parse(own.otherSecrets) : [])],
  }
}

/** Checks a token against each secret the project accepts, see `verifyToken`. */
export async function verifyWithAny(token, secrets, now = Date.now()) {
  let refusal
  for (const secret of secrets) {
    try {
      return await verifyToken(token, secret, now)
    } catch (error) {
      if (!(error instanceof TokenError)) throw error
      refusal = error
      // Any other reason would be the same with the next secret
      if (!(error instanceof WrongKeyError)) break
    }
  }
  throw refusal ?? new TokenError('The token was not signed by this project')
}

/** The token of a request: `Authorization: Bearer <token>` */
export function bearerOf(headers) {
  const match = /^Bearer\s+(.+)$/i.exec(headers.get('authorization') ?? '')
  return match ? match[1].trim() : null
}

export async function shortHash(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * What a function sees in `Deno.env`: the project's address and keys, as on Supabase,
 * and the secrets set for the project. Nothing of the runtime's own environment.
 * @returns {[string, string][]}
 */
export function workerEnv(settings, secrets) {
  const env = new Map()
  for (const [name, value] of Object.entries(secrets ?? {})) {
    if (!RESERVED_ENV.test(name) && typeof value === 'string') env.set(name, value)
  }
  env.set('SUPABASE_URL', settings.apiUrl)
  env.set('SUPABASE_ANON_KEY', settings.anonKey)
  env.set('SUPABASE_SERVICE_ROLE_KEY', settings.serviceKey)
  env.set('SOCKET_PUBLIC_URL', settings.publicUrl || settings.apiUrl)
  env.set('SOCKET_PROJECT_REF', settings.ref)
  return [...env.entries()]
}

/** The folder a version of a function is unpacked into. A new folder means a new worker. */
export function versionFolder(root, slug, version, stamp) {
  return `${root}/${slug}/${version}-${stamp}`
}

/** `/work/hello/3-ab12cd34` is function `hello` */
export function slugOfServicePath(root, servicePath) {
  if (typeof servicePath !== 'string' || !servicePath.startsWith(`${root}/`)) return null
  const [slug] = servicePath.slice(root.length + 1).split('/')
  return SLUG_PATTERN.test(slug) ? slug : null
}

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/** Browsers ask first; a refusal from the runtime itself must be readable by them too */
export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

/**
 * Collects log lines and sends them to Studio in batches. Lines are dropped, oldest
 * first, when Studio cannot be reached: a function must not wait for its log.
 */
export function createLogShipper({
  send,
  limit = 2000,
  batch = 200,
  everyMs = 1000,
  timer = setInterval,
}) {
  let queue = []
  let sending = false
  async function flush() {
    if (sending || queue.length === 0) return
    sending = true
    const lines = queue.slice(0, batch)
    try {
      await send(lines)
      queue = queue.slice(lines.length)
    } catch {
      // kept for the next round
    } finally {
      sending = false
    }
  }
  const handle = timer(flush, everyMs)
  return {
    push(line) {
      queue.push(line)
      if (queue.length > limit) queue = queue.slice(queue.length - limit)
    },
    flush,
    size: () => queue.length,
    stop: () => clearInterval(handle),
  }
}
