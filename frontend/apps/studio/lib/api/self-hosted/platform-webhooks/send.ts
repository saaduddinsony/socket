// One attempt to hand a message to an endpoint.
//
// The address was typed into the dashboard, and what the endpoint answers is shown there. So
// a request only ever goes to the public internet: otherwise this form would be a way to
// read what listens inside this server's network. A server whose receivers are on its own
// network can allow that with SOCKET_WEBHOOKS_ALLOW_PRIVATE=true in .env.

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'

import {
  isPublicAddress,
  resolvePublic,
  UnsafeAddressError,
  type Resolver,
} from '../oauth/safe-fetch'

const TIMEOUT_MS = 15_000
/** What is kept of an answer, to show it. An endpoint's answer is a word or two. */
const KEEP_BYTES = 4 * 1024
/** An answer longer than this is not read to its end */
const READ_BYTES = 64 * 1024

export type SendResult = {
  ok: boolean
  /** The status the endpoint answered with. Undefined: it did not answer. */
  status?: number
  body?: string
  error?: string
}

// Deployment settings, read when used so that tests can set them
const env: NodeJS.ProcessEnv = process.env

export const privateReceiversAllowed = () =>
  /^(true|on|1)$/i.test(env.SOCKET_WEBHOOKS_ALLOW_PRIVATE ?? '')

/** Checks an address when it is saved. Throws with a sentence for the person who typed it. */
export function checkEndpointUrl(value: unknown): URL {
  let url: URL
  try {
    url = new URL(String(value ?? '').trim())
  } catch {
    throw new UnsafeAddressError('This is not an address. It should start with https://')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UnsafeAddressError('The address must start with https:// or http://')
  }
  if (url.username || url.password) {
    throw new UnsafeAddressError(
      'The address must not contain a user name or password. Use a custom header instead.'
    )
  }
  if (privateReceiversAllowed()) return url
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) ? !isPublicAddress(host) : !host.includes('.')) {
    throw new UnsafeAddressError(
      'This address is inside a private network. Webhooks only go to public addresses, unless SOCKET_WEBHOOKS_ALLOW_PRIVATE is set to true in .env.'
    )
  }
  return url
}

/** Headers the message itself needs. A custom header cannot replace them. */
const RESERVED = /^(host|connection|content-(length|type|encoding)|transfer-encoding|te|trailer|upgrade|expect|keep-alive|proxy-.*|webhook-.*)$/i

/** Checks the name and value of a custom header. Returns what is wrong, or null. */
export function headerProblem(name: string, value: string): string | null {
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name)) {
    return `"${name.slice(0, 40)}" is not a valid header name`
  }
  if (RESERVED.test(name)) return `Socket sets the header "${name}" itself`
  if (value.length > 4096 || /[^\t\x20-\x7e\x80-\xff]/.test(value)) {
    return `The value of the header "${name}" has characters a header cannot carry, or is too long`
  }
  return null
}

export async function sendMessage(
  {
    url: address,
    body,
    headers,
  }: { url: string; body: string; headers: Record<string, string> },
  { timeoutMs = TIMEOUT_MS, resolver }: { timeoutMs?: number; resolver?: Resolver } = {}
): Promise<SendResult> {
  let url: URL
  let pinned: { address: string; family: number } | undefined
  try {
    url = checkEndpointUrl(address)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(host)) pinned = { address: host, family: net.isIP(host) }
    else if (!privateReceiversAllowed()) [pinned] = await resolvePublic(host, resolver)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The address is not valid' }
  }

  return new Promise((resolve) => {
    let settled = false
    const chunks: Buffer[] = []
    let size = 0
    let status: number | undefined
    const answer = () =>
      Buffer.concat(chunks)
        .subarray(0, KEEP_BYTES)
        .toString('utf8')
        // The database cannot store a zero byte
        .replaceAll('\u0000', '')
    const finish = (error?: string) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      request.destroy()
      const ok = status !== undefined && status >= 200 && status < 300
      resolve({ ok, status, body: answer() || undefined, error: ok ? undefined : error })
    }

    const request = (url.protocol === 'https:' ? https : http).request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          connection: 'close',
        },
        // A new connection each time, to the address that was checked above
        agent: false,
        ...(pinned && {
          lookup: ((_host: string, options: unknown, callback: Function) => {
            const all =
              typeof options === 'object' && options !== null && (options as { all?: boolean }).all
            if (all) callback(null, [pinned])
            else callback(null, pinned!.address, pinned!.family)
          }) as never,
        }),
      },
      (response) => {
        status = response.statusCode
        // Redirects are not followed: the address someone typed is the one that gets the data
        const problem =
          status && status >= 300 && status < 400
            ? `It answered ${status} and points to another address. Enter that address instead.`
            : `It answered ${status}`
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size <= KEEP_BYTES + chunk.length) chunks.push(chunk)
          if (size > READ_BYTES) finish(problem)
        })
        response.on('end', () => finish(problem))
        response.on('error', () => finish(problem))
      }
    )
    const deadline = setTimeout(
      () =>
        finish(
          status === undefined
            ? `It did not answer within ${Math.round(timeoutMs / 1000)} seconds`
            : `It answered ${status}, but did not finish its answer`
        ),
      timeoutMs
    )
    request.on('error', (error: NodeJS.ErrnoException) =>
      finish(connectionProblem(error.code ?? '', error.message))
    )
    request.end(body)
  })
}

function connectionProblem(code: string, message: string): string {
  if (code === 'ECONNREFUSED') return 'Nothing listens at this address (connection refused)'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Its name could not be found'
  if (code === 'ECONNRESET') return 'It closed the connection without an answer'
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'It could not be reached'
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|SSL/i.test(`${code} ${message}`)) {
    return `Its HTTPS certificate is not valid (${code || message})`
  }
  return `It could not be reached${code ? ` (${code})` : ''}`
}
