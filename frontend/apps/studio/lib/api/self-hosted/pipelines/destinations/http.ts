import crypto from 'node:crypto'

import { formatLsn } from '../pgoutput'
import type { Change, Row, SourceTable } from '../changes'
import { parseHeaderLines, parseWebAddress, patiently, post, type WebAnswer } from '../web'
import { DestinationError, type Destination } from './types'
import type { HttpConfig } from '@/lib/pipelines/pipelines'

export const MAX_CHANGES_PER_REQUEST = 500
const MAX_BYTES_PER_REQUEST = 1024 * 1024

/** A value as JSON. Numbers that JavaScript would round stay text. */
function jsonValue(type: string, value: string | null): unknown {
  if (value === null) return null
  switch (type.replace(/\(.*?\)/, '')) {
    case 'boolean':
      return value === 't' || value === 'true'
    case 'smallint':
    case 'integer':
      return Number(value)
    case 'real':
    case 'double precision':
      return Number.isFinite(Number(value)) ? Number(value) : value
    case 'json':
    case 'jsonb':
      try {
        return JSON.parse(value)
      } catch {
        return value
      }
    default:
      return value
  }
}

function jsonRow(table: SourceTable, row: Row) {
  const types = new Map(table.columns.map(({ name, type }) => [name, type]))
  return Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, jsonValue(types.get(name) ?? 'text', value)])
  )
}

export function httpChange(change: Change) {
  const { table, row, key } = change
  const missing = row ? table.columns.filter(({ name }) => !(name in row)).map((c) => c.name) : []
  return {
    /** The same change has the same id when it is sent again */
    id: `${formatLsn(change.lsn)}:${change.sequence}`,
    op: change.op,
    schema: table.schema,
    table: table.name,
    committed_at: change.committedAt?.toISOString() ?? null,
    ...(key ? { key: jsonRow(table, key) } : {}),
    ...(row ? { row: jsonRow(table, row) } : {}),
    // Large values that did not change and could not be looked up any more
    ...(missing.length > 0 ? { not_sent: missing } : {}),
  }
}

/** `t=<seconds>,v1=<hex>`: HMAC-SHA256 over "<seconds>.<body>" */
export function signature(secret: string, body: string, now = Date.now()) {
  const seconds = Math.floor(now / 1000)
  const mac = crypto.createHmac('sha256', secret).update(`${seconds}.${body}`).digest('hex')
  return `t=${seconds},v1=${mac}`
}

export class HttpDestination implements Destination {
  constructor(
    private send: (body: string) => Promise<WebAnswer>,
    private about: { id: string; name: string; project: string }
  ) {}

  async prepare() {}
  async reset() {}
  async close() {}

  async write(changes: Change[]) {
    let batch: string[] = []
    let bytes = 0
    for (const change of changes) {
      const text = JSON.stringify(httpChange(change))
      const size = Buffer.byteLength(text)
      if (
        batch.length > 0 &&
        (batch.length >= MAX_CHANGES_PER_REQUEST || bytes + size > MAX_BYTES_PER_REQUEST)
      ) {
        await this.flush(batch)
        batch = []
        bytes = 0
      }
      batch.push(text)
      bytes += size
    }
    if (batch.length > 0) await this.flush(batch)
  }

  async flush(changes: string[]) {
    const { id, name, project } = this.about
    const answer = await this.send(
      `{"pipeline":${JSON.stringify({ id, name })},"project":${JSON.stringify(project)},"changes":[${changes.join(',')}]}`
    )
    if (answer.status < 200 || answer.status > 299) {
      const why = answer.status >= 300 && answer.status < 400 ? ' (redirects are not followed)' : ''
      throw new DestinationError(`The address answered ${answer.status}${why}`)
    }
  }
}

/** 429 and all of 5xx: the receiver may take the same request a moment later */
const isPassing = (status: number) => status === 429 || status >= 500

export function openHttp(
  about: { id: string; name: string; project: string },
  config: HttpConfig,
  { signal, once = false }: { signal?: AbortSignal; once?: boolean } = {}
): HttpDestination {
  const url = parseWebAddress(config.url)
  const headers = parseHeaderLines(config.headers)
  const { signing_secret: secret } = config
  const sendOnce = (body: string) =>
    post(
      url,
      body,
      { ...headers, ...(secret ? { 'X-Socket-Signature': signature(secret, body) } : {}) },
      { signal, timeout: 30_000 }
    )
  return new HttpDestination(
    (body) => (once ? sendOnce(body) : patiently(() => sendOnce(body), isPassing, signal)),
    about
  )
}
