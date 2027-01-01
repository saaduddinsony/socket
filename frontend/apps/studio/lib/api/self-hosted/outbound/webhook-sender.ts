// The one place where Socket posts JSON to an address a person entered: platform
// webhooks and alerts both send through here, so the rules are the same for both.
//
//   - Only http and https, no login in the address, no redirects: a redirect would carry
//     the headers, which can hold keys, to an address nobody entered.
//   - Never to this server's own services. Studio sits on the internal network next to
//     services that trust every caller on it, so the address is checked at the moment of
//     connecting, after its name was resolved.
//   - Signed, when a secret is given, the way the Standard Webhooks specification says
//     (https://www.standardwebhooks.com), so receivers can use any library for it.

import crypto from 'node:crypto'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'

export class WebhookAddressError extends Error {}

export const WEBHOOK_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 8 * 1024

/** Checks an address as a person typed it. Returns it in its normal form. */
export function validateWebhookUrl(input: unknown, what = 'The webhook address'): string {
  const text = typeof input === 'string' ? input.trim() : ''
  if (!text) throw new WebhookAddressError(`${what} is missing`)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new WebhookAddressError(`${what} is not a web address`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WebhookAddressError(`${what} must start with https:// or http://`)
  }
  if (url.username || url.password) {
    throw new WebhookAddressError('Put a key in a header, not in the address')
  }
  if (url.href.length > 2000) throw new WebhookAddressError(`${what} is too long`)
  return url.href
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/
/** Headers a caller may not set: they belong to the request itself or to the signature. */
const RESERVED_HEADERS = /^(host|content-length|content-type|connection|transfer-encoding|webhook-(id|timestamp|signature))$/i

export function validateWebhookHeaders(input: unknown): Record<string, string> {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new WebhookAddressError('Headers must be given as names and values')
  }
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
    if (!HEADER_NAME.test(name)) throw new WebhookAddressError(`"${name}" is not a header name`)
    if (RESERVED_HEADERS.test(name)) {
      throw new WebhookAddressError(`The header ${name} is set by Socket and cannot be changed`)
    }
    if (typeof value !== 'string' || /[\r\n\0]/.test(value) || value.length > 4000) {
      throw new WebhookAddressError(`The value of the header ${name} is not valid`)
    }
    headers[name] = value
  }
  if (Object.keys(headers).length > 20) throw new WebhookAddressError('At most 20 headers')
  return headers
}

// ---------------------------------------------------------------------------
// Addresses that are never called
// ---------------------------------------------------------------------------

function ipv4ToInt(address: string) {
  return address.split('.').reduce((sum, part) => (sum << 8) + Number(part), 0) >>> 0
}

function inCidr(address: string, cidr: string) {
  const [base, bitsText] = cidr.split('/')
  const bits = Number(bitsText)
  if (net.isIPv4(address) && net.isIPv4(base)) {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
    return (ipv4ToInt(address) & mask) === (ipv4ToInt(base) & mask)
  }
  return false
}

/** The networks this process itself sits on: on a server, Socket's internal Docker networks. */
export function ownNetworks(interfaces = os.networkInterfaces()): string[] {
  const networks: string[] = []
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || !entry.cidr) continue
      if (entry.family === 'IPv4') networks.push(entry.cidr)
    }
  }
  return networks
}

/** Why an address may not be called, or null when it may. */
export function blockedAddress(address: string, networks = ownNetworks()): string | null {
  let ip = address
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) ip = mapped[1]
  if (net.isIPv4(ip)) {
    if (inCidr(ip, '127.0.0.0/8') || inCidr(ip, '0.0.0.0/8')) return 'it is this server itself'
    if (inCidr(ip, '169.254.0.0/16')) return 'it is an address of the hosting company’s internal service'
    if (networks.some((cidr) => inCidr(ip, cidr))) return 'it is on Socket’s internal network'
    return null
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase()
    if (lower === '::1' || lower === '::') return 'it is this server itself'
    if (/^fe[89ab]/.test(lower)) return 'it is a link-local address'
    if (/^f[cd]/.test(lower) && process.env.SOCKET_WEBHOOK_ALLOW_INTERNAL !== 'true') {
      return 'it is on an internal network'
    }
    return null
  }
  return 'it is not an address'
}

const allowInternal = () => process.env.SOCKET_WEBHOOK_ALLOW_INTERNAL === 'true'

/** Resolves a name and refuses the answer when it leads inside. Used at connect time. */
function guardedLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: any, family?: number) => void
) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '')
    const list = addresses as dns.LookupAddress[]
    if (!allowInternal()) {
      for (const entry of list) {
        const blocked = blockedAddress(entry.address)
        if (blocked) {
          const refusal: NodeJS.ErrnoException = new Error(
            `Socket does not call ${hostname}: ${blocked}`
          )
          refusal.code = 'ESOCKETBLOCKED'
          return callback(refusal, '')
        }
      }
    }
    if (options.all) return callback(null, list)
    callback(null, list[0].address, list[0].family)
  })
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/** A new signing secret, in the form Standard Webhooks libraries read. */
export const newSigningSecret = () => `whsec_${crypto.randomBytes(24).toString('base64')}`

export function signWebhook(secret: string, id: string, timestamp: number, body: string) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const digest = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
  return `v1,${digest}`
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export type WebhookResult = {
  /** The receiver answered with a status from 200 to 299 */
  ok: boolean
  status: number | null
  /** What went wrong, in words for a person. null when ok */
  error: string | null
  /** The start of the receiver's answer */
  responseBody: string
  durationMs: number
}

export type WebhookRequest = {
  url: string
  /** Extra headers, already validated */
  headers?: Record<string, string>
  body: unknown
  /** Signs the request when given */
  secret?: string | null
  /** The same for every attempt of one event, so a receiver can drop repeats */
  id?: string
  timeoutMs?: number
}

function describe(error: NodeJS.ErrnoException) {
  if (error.code === 'ESOCKETBLOCKED') return error.message
  if (error.code === 'ENOTFOUND') return 'The webhook could not be reached: the name does not resolve'
  return `The webhook could not be reached: ${error.code ?? error.message}`
}

/** Posts once. Never throws: the result says what happened. */
export function sendWebhook(request: WebhookRequest): Promise<WebhookResult> {
  const started = Date.now()
  const done = (result: Omit<WebhookResult, 'durationMs'>): WebhookResult => ({
    ...result,
    durationMs: Date.now() - started,
  })
  return new Promise((resolve) => {
    let url: URL
    try {
      url = new URL(validateWebhookUrl(request.url))
    } catch (error) {
      return resolve(done({ ok: false, status: null, error: (error as Error).message, responseBody: '' }))
    }
    // An address given as numbers is never looked up, so it is checked here
    const literal = url.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(literal) && !allowInternal()) {
      const blocked = blockedAddress(literal)
      if (blocked) {
        return resolve(
          done({
            ok: false,
            status: null,
            error: `Socket does not call ${literal}: ${blocked}`,
            responseBody: '',
          })
        )
      }
    }

    const payload = typeof request.body === 'string' ? request.body : JSON.stringify(request.body)
    const id = request.id ?? `msg_${crypto.randomUUID()}`
    const timestamp = Math.floor(started / 1000)
    const headers: Record<string, string | number> = {
      'User-Agent': 'Socket-Webhooks/1',
      ...request.headers,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
    }
    if (request.secret) headers['webhook-signature'] = signWebhook(request.secret, id, timestamp, payload)

    const client = url.protocol === 'https:' ? https : http
    const outgoing = client.request(
      url,
      {
        method: 'POST',
        headers,
        lookup: guardedLookup as net.LookupFunction,
        timeout: request.timeoutMs ?? WEBHOOK_TIMEOUT_MS,
        agent: false,
      },
      (response) => {
        const status = response.statusCode ?? 0
        let received = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          if (received.length < MAX_RESPONSE_BYTES) received += chunk
        })
        response.on('end', () => {
          const responseBody = received.slice(0, MAX_RESPONSE_BYTES)
          if (status >= 300 && status < 400) {
            return resolve(
              done({
                ok: false,
                status,
                error: `The webhook answered ${status} and points to another address. Enter the final address.`,
                responseBody,
              })
            )
          }
          const ok = status >= 200 && status < 300
          resolve(
            done({ ok, status, error: ok ? null : `The webhook answered ${status}`, responseBody })
          )
        })
        response.on('error', () =>
          resolve(done({ ok: false, status, error: 'The answer of the webhook broke off', responseBody: '' }))
        )
      }
    )
    outgoing.on('timeout', () => {
      const timeout: NodeJS.ErrnoException = new Error('no answer in time')
      timeout.code = 'ETIMEDOUT'
      outgoing.destroy(timeout)
    })
    outgoing.on('error', (error: NodeJS.ErrnoException) =>
      resolve(done({ ok: false, status: null, error: describe(error), responseBody: '' }))
    )
    outgoing.end(payload)
  })
}
