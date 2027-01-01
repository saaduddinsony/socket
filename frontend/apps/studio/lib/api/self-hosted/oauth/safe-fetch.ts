// Fetching a document from an address that a stranger chose.
//
// An app that signs in with a Client ID Metadata Document names itself by an HTTPS address,
// and Socket reads that address. Whoever starts a sign-in picks it, so it must never reach
// this server's own network: not the database, not the cloud provider's metadata service,
// not a router. Every name is resolved here, every address it resolves to must be a public
// one, and the connection goes to exactly the address that was checked.

import dns from 'node:dns'
import https from 'node:https'
import net from 'node:net'

export class UnsafeAddressError extends Error {}
export class FetchFailedError extends Error {}

const V4_BLOCKED: [number, number, number][] = [
  // [first octet, second octet (or -1), prefix length]
  [0, -1, 8], // "this network"
  [10, -1, 8], // private
  [100, 64, 10], // carrier-grade NAT
  [127, -1, 8], // loopback
  [169, 254, 16], // link-local, cloud metadata
  [172, 16, 12], // private
  [192, 0, 24], // protocol assignments
  [192, 168, 16], // private
  [198, 18, 15], // benchmarking
]

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = value * 256 + octet
  }
  return value
}

function isPublicIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip)
  if (value === null) return false
  // Multicast, reserved and broadcast
  if (value >= 224 * 2 ** 24) return false
  // Documentation ranges
  if (value >>> 8 === 0xc00002 || value >>> 8 === 0xc63364 || value >>> 8 === 0xcb0071) {
    return false
  }
  // 6to4 relay anycast
  if (value >>> 8 === 0xc05863) return false
  for (const [first, second, bits] of V4_BLOCKED) {
    const base = first * 2 ** 24 + (second < 0 ? 0 : second * 2 ** 16)
    const size = 2 ** (32 - bits)
    if (value >= base && value < base + size) return false
  }
  return true
}

/** Expands an IPv6 address to its eight groups, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  // An IPv4 tail: turn it into two groups
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const value = ipv4ToInt(tail)
    if (value === null) return null
    text = `${text.slice(0, lastColon + 1)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const parse = (part: string) => (part === '' ? [] : part.split(':'))
  const head = parse(halves[0])
  const rest = halves.length === 2 ? parse(halves[1]) : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest]
  const numbers = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : -1))
  return numbers.includes(-1) ? null : numbers
}

function isPublicIpv6(ip: string): boolean {
  const groups = ipv6Groups(ip)
  if (!groups) return false
  const embedded = (high: number, low: number) =>
    isPublicIpv4(`${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`)
  // IPv4 written as IPv6 (::ffff:a.b.c.d, ::a.b.c.d) and the NAT64 prefix: judge the IPv4 inside
  if (groups.slice(0, 5).every((group) => group === 0)) {
    if (groups[5] === 0xffff || groups[5] === 0) {
      if (groups[5] === 0 && groups[6] === 0) return false // :: and ::1
      return embedded(groups[6], groups[7])
    }
  }
  // NAT64 is only 64:ff9b::/96. The rest of 64:ff9b::/16, the local-use 64:ff9b:1::/48
  // included, is not public whatever its last 32 bits say
  if (groups[0] === 0x64 && groups[1] === 0xff9b) {
    if (!groups.slice(2, 6).every((group) => group === 0)) return false
    return embedded(groups[6], groups[7])
  }
  // 6to4 carries an IPv4 address in groups 1 and 2
  if (groups[0] === 0x2002) return embedded(groups[1], groups[2])
  // Only global unicast (2000::/3) is public. That leaves out unique local (fc00::/7),
  // link-local (fe80::/10), multicast and everything unassigned.
  if ((groups[0] & 0xe000) !== 0x2000) return false
  // Documentation, Teredo, ORCHID and other special blocks inside 2001::/23
  if (groups[0] === 0x2001 && (groups[1] === 0xdb8 || groups[1] < 0x200)) return false
  return true
}

/** True for an address on the public internet. Everything doubtful is not. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip)
  if (family === 4) return isPublicIpv4(ip)
  if (family === 6) return isPublicIpv6(ip)
  return false
}

const BLOCKED_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.lan',
  '.home',
  '.intranet',
  '.test',
]

/**
 * Checks the shape of an address before anything is looked up. Returns the parsed address,
 * or throws UnsafeAddressError with a sentence that can be shown to the person signing in.
 *
 * `allowHost` is one exact host the server's owner named in an environment variable, for a
 * company's own provider that runs on a private name (e.g. Keycloak inside the network). Only
 * that host, matched exactly, skips the private-name check; the default still refuses private
 * names, and nothing but the owner's env can set it.
 */
export function checkPublicHttpsUrl(value: string, allowHost?: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new UnsafeAddressError('It is not an address')
  }
  if (url.protocol !== 'https:') throw new UnsafeAddressError('It must start with https://')
  if (url.username || url.password) throw new UnsafeAddressError('It must not contain a login')
  if (url.port && url.port !== '443') throw new UnsafeAddressError('It must use the standard port')
  if (url.hash) throw new UnsafeAddressError('It must not contain a # part')
  const host = url.hostname.toLowerCase()
  // new URL() turns 0x7f.1, 2130706433 and similar into dotted numbers, so this catches them
  if (net.isIP(host) || host.startsWith('[')) {
    throw new UnsafeAddressError('It must be a name, not a numeric address')
  }
  if (allowHost !== undefined && host === allowHost.toLowerCase()) return url
  if (!host.includes('.') || host.endsWith('.')) {
    throw new UnsafeAddressError('It must be a full public name')
  }
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new UnsafeAddressError('It is a name for private networks')
  }
  return url
}

type LookupAddress = { address: string; family: number }
export type Resolver = (hostname: string) => Promise<LookupAddress[]>

const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses)
    )
  })

/**
 * Resolves a name and returns its addresses, but only when every one of them is public.
 * One private address among them is enough to refuse: which one a connection uses is not
 * ours to choose later.
 */
export async function resolvePublic(
  hostname: string,
  resolver: Resolver = systemResolver,
  allowPrivate = false
): Promise<LookupAddress[]> {
  let addresses: LookupAddress[]
  try {
    addresses = await resolver(hostname)
  } catch {
    throw new FetchFailedError('Its name could not be found')
  }
  if (addresses.length === 0) throw new FetchFailedError('Its name could not be found')
  // `allowPrivate` is set only for the one host the server's owner named in its env (above).
  if (!allowPrivate && !addresses.every(({ address }) => isPublicAddress(address))) {
    throw new UnsafeAddressError('It points at a private network')
  }
  return addresses
}

export type PublicJsonOptions = {
  timeoutMs?: number
  maxBytes?: number
  /** For tests: where names resolve to. */
  resolver?: Resolver
  /** For tests: what makes the request. Receives the address that was checked. */
  transport?: typeof https.request
  /**
   * One exact host that may resolve to a private address, from the server owner's environment
   * only (a company's own provider on a private name). Every other host stays public-only.
   */
  allowHost?: string
}

/**
 * Makes one guarded HTTPS request to a public address and returns a JSON answer. No redirects
 * are followed, the answer must be a 200 with a JSON body below `maxBytes`, and the whole
 * exchange has one deadline. The address is checked and pinned the same way for every method.
 */
async function requestPublicJson(
  value: string,
  {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 5000,
    maxBytes = 64 * 1024,
    resolver,
    transport = https.request,
    allowHost,
  }: PublicJsonOptions & {
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
  } = {}
): Promise<unknown> {
  const url = checkPublicHttpsUrl(value, allowHost)
  const allowed = allowHost !== undefined && url.hostname.toLowerCase() === allowHost.toLowerCase()
  const addresses = await resolvePublic(url.hostname, resolver, allowed)
  const pinned = addresses[0]

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error: Error | null, body?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      request.destroy()
      if (error) reject(error)
      else resolve(body)
    }

    const request = transport(
      {
        protocol: 'https:',
        host: url.hostname,
        servername: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          accept: 'application/json',
          'user-agent': 'socket-client-metadata',
          ...(body !== undefined ? { 'content-length': Buffer.byteLength(body).toString() } : {}),
          ...headers,
        },
        // A new connection each time, to the address that was checked above. The name is
        // never resolved a second time, so it cannot change between the check and the use.
        agent: false,
        lookup: ((_hostname: string, options: unknown, callback: Function) => {
          const wantsAll =
            typeof options === 'object' && options !== null && (options as { all?: boolean }).all
          if (wantsAll) callback(null, [pinned])
          else callback(null, pinned.address, pinned.family)
        }) as never,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume()
          return finish(new FetchFailedError(`It answered ${response.statusCode}`))
        }
        const type = String(response.headers['content-type'] ?? '').toLowerCase()
        if (!/^application\/([a-z0-9.+-]+\+)?json\b/.test(type)) {
          response.resume()
          return finish(new FetchFailedError('It did not answer with JSON'))
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) return finish(new FetchFailedError('Its answer is too large'))
          chunks.push(chunk)
        })
        response.on('end', () => {
          try {
            finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            finish(new FetchFailedError('Its answer is not valid JSON'))
          }
        })
        response.on('error', () => finish(new FetchFailedError('The connection broke')))
      }
    )
    const deadline = setTimeout(
      () => finish(new FetchFailedError('It took too long to answer')),
      timeoutMs
    )
    request.on('error', () => finish(new FetchFailedError('It could not be reached')))
    request.end(body)
  })
}

/** GETs a JSON document from a public HTTPS address, through the guard above. */
export function fetchPublicJson(
  value: string,
  options: PublicJsonOptions & { headers?: Record<string, string> } = {}
): Promise<unknown> {
  return requestPublicJson(value, options)
}

/**
 * POSTs a form to a public HTTPS address and returns its JSON answer, through the same guard.
 * For the OAuth token exchange: the body is application/x-www-form-urlencoded, and `headers`
 * carries the client authentication (HTTP Basic). Nothing read here is ever logged.
 */
export function fetchPublicJsonPost(
  value: string,
  form: Record<string, string>,
  options: PublicJsonOptions & { headers?: Record<string, string> } = {}
): Promise<unknown> {
  const body = new URLSearchParams(form).toString()
  return requestPublicJson(value, {
    ...options,
    method: 'POST',
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...options.headers },
  })
}
