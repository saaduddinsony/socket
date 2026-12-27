// Web requests to a destination. Node's own client rather than `fetch`, because it lets
// the address that was checked be the address that is connected to.

import http from 'node:http'
import https from 'node:https'

import { AddressError, resolveAllowed } from './addresses'
import { DestinationError } from './destinations/types'

const MAX_ANSWER = 64 * 1024
/** Socket sets these itself */
const RESERVED = new Set([
  'content-type',
  'content-length',
  'host',
  'transfer-encoding',
  'connection',
])

export function parseWebAddress(text: string): URL {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new DestinationError('The address is not a web address')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new DestinationError('The address must start with https:// or http://')
  }
  if (url.username || url.password) {
    throw new DestinationError('Leave the user name and password out of the address')
  }
  return url
}

export function parseHeaderLines(text = ''): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const match = /^\s*([A-Za-z0-9!#$%&'*+.^_`|~-]{1,100})\s*:\s*(.+?)\s*$/.exec(line)
    if (!match || /[\r\0]/.test(match[2])) {
      throw new DestinationError('Write each header as "Name: value", one per line')
    }
    if (RESERVED.has(match[1].toLowerCase())) {
      throw new DestinationError(`The header ${match[1]} is set by Socket and cannot be changed`)
    }
    headers[match[1]] = match[2]
  }
  return headers
}

export type WebAnswer = { status: number; body: string }

export async function post(
  url: URL,
  body: string,
  headers: Record<string, string>,
  { timeout = 60_000, signal }: { timeout?: number; signal?: AbortSignal } = {}
): Promise<WebAnswer> {
  const address = await resolveAllowed(url.hostname, { refuseOwnNetworks: true })
  const isHttps = url.protocol === 'https:'
  return new Promise((resolve, reject) => {
    const request = (isHttps ? https : http).request(
      {
        method: 'POST',
        host: address,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        ...(isHttps && !/^[\d.]+$|:/.test(url.hostname) ? { servername: url.hostname } : {}),
        headers: {
          'User-Agent': 'socket-pipelines',
          'Content-Type': 'application/json',
          ...headers,
          Host: url.host,
          'Content-Length': Buffer.byteLength(body),
        },
        timeout,
        signal,
      },
      (response) => {
        const parts: Buffer[] = []
        let size = 0
        response.on('data', (part: Buffer) => {
          if (size < MAX_ANSWER) parts.push(part)
          size += part.length
        })
        response.on('error', reject)
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(parts).toString('utf8').slice(0, MAX_ANSWER),
          })
        )
      }
    )
    request.on('timeout', () =>
      request.destroy(new Error('The destination did not answer in time'))
    )
    request.on('error', reject)
    request.end(body)
  })
}

/** Waits between tries. Long enough for a restart of the receiver, short enough to hold a copy open */
const WAITS_MS = [1000, 3000, 8000]

/**
 * Sends again after a short failure. A copy of a big table has to begin anew when the
 * pipeline starts over, so a single failed request must not be enough for that.
 */
export async function patiently(
  send: () => Promise<WebAnswer>,
  isPassing: (status: number) => boolean,
  signal?: AbortSignal,
  waits = WAITS_MS
): Promise<WebAnswer> {
  for (const wait of waits) {
    try {
      const answer = await send()
      if (!isPassing(answer.status)) return answer
    } catch (error) {
      if (signal?.aborted || error instanceof AddressError) throw error
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, wait)
      function done() {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      signal?.addEventListener('abort', done)
    })
    if (signal?.aborted) break
  }
  return send()
}
