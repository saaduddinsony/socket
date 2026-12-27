// Sending logs on to other tools ("log drains").
//
// A destination belongs to a project. Studio reads that project's new lines from the log
// store, where secrets are already removed, and posts them to the destination every few
// seconds. Where a destination stopped is kept with it, so nothing is sent twice and a
// destination that was down gets the lines it missed, up to a day back.

import crypto from 'node:crypto'

import { queryLogsAfter, logStoreUrl, type LogLine } from './log-store'
import { runWithDefaultStack } from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'
import { databaseMark, readSecret, storeSecret } from './server-keys'

// Socket's own tables are in the default database, whichever project is asked about
function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export const LOG_DRAIN_KINDS = ['http', 'loki'] as const
export type LogDrainKind = (typeof LOG_DRAIN_KINDS)[number]

type LogDrainRow = {
  id: string
  project_ref: string
  name: string
  kind: LogDrainKind
  url: string
  headers: Record<string, string>
  services: string[]
  enabled: boolean
  cursor: string | null
  last_error: string | null
  last_sent_at: string | null
  lines_sent: string | number
  created_at: string
}

/** What the dashboard gets. Header values can be keys, so only their names leave the server. */
export type LogDrain = {
  id: string
  name: string
  kind: LogDrainKind
  url: string
  headerNames: string[]
  services: string[]
  enabled: boolean
  lastError: string | null
  lastSentAt: string | null
  linesSent: number
  createdAt: string
}

export type LogDrainInput = {
  name?: unknown
  kind?: unknown
  url?: unknown
  headers?: unknown
  username?: unknown
  password?: unknown
  services?: unknown
}

export class LogDrainInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LogDrainInputError'
  }
}

export const MAX_DRAINS_PER_PROJECT = 10
const BATCH = 1000
const BATCHES_PER_RUN = 5
/** Lines newer than this may still be on their way into the store */
const SETTLE_MS = 10_000
const MAX_CATCH_UP_MS = 24 * 60 * 60 * 1000
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/
const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/
// Set by Studio for every request, so a destination cannot be given them
const RESERVED_HEADERS = new Set(['content-type', 'content-length', 'host', 'transfer-encoding'])

// The database the table was prepared in, see `databaseMark`
let readyFor: string | null = null

async function ensureTable() {
  const mark = databaseMark()
  if (readyFor === mark) return
  const { error } = await executeQuery({
    query: `
      CREATE TABLE IF NOT EXISTS _socket_metadata.log_drains (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_ref text NOT NULL,
        name text NOT NULL,
        kind text NOT NULL,
        url text NOT NULL,
        headers jsonb NOT NULL DEFAULT '{}'::jsonb,
        services text[] NOT NULL DEFAULT '{}',
        enabled boolean NOT NULL DEFAULT true,
        cursor text,
        last_error text,
        last_sent_at timestamptz,
        lines_sent bigint NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        -- Where the lines go and with which keys, sealed. The columns above only show it.
        target text
      );
      CREATE INDEX IF NOT EXISTS log_drains_project_ref_idx
        ON _socket_metadata.log_drains (project_ref);
      REVOKE ALL ON _socket_metadata.log_drains FROM PUBLIC, anon, authenticated;`,
  })
  if (error) throw error
  readyFor = mark
}

type Target = Pick<LogDrainRow, 'kind' | 'url' | 'headers' | 'services'>
type StoredRow = LogDrainRow & { target: string | null }

const targetPurpose = (row: { id: string; project_ref: string }) =>
  `log-drain:${row.project_ref}:${row.id}`

/** A destination as Studio saved it. One that was changed or added in the database is none. */
function openRow({ target, ...row }: StoredRow): LogDrainRow | null {
  const text = target ? readSecret(target, targetPurpose(row)) : undefined
  if (!text) return null
  const { kind, url, headers, services } = JSON.parse(text) as Target
  return { ...row, kind, url, headers, services }
}
const openRows = (rows: StoredRow[] | undefined) =>
  (rows ?? []).map(openRow).filter((row): row is LogDrainRow => !!row)

function toPublic(row: LogDrainRow): LogDrain {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    url: row.url,
    headerNames: Object.keys(row.headers ?? {}),
    services: row.services ?? [],
    enabled: row.enabled,
    lastError: row.last_error,
    lastSentAt: row.last_sent_at,
    linesSent: Number(row.lines_sent),
    createdAt: row.created_at,
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

/** Reads `Name: value` lines, or an object, into headers. */
export function parseHeaders(input: unknown): Record<string, string> {
  const pairs: [string, string][] = []
  if (typeof input === 'string') {
    for (const line of input.split('\n')) {
      if (!line.trim()) continue
      const colon = line.indexOf(':')
      if (colon < 1) throw new LogDrainInputError(`"${line.trim()}" is not "Name: value"`)
      pairs.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()])
    }
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [name, value] of Object.entries(input)) pairs.push([name, text(value)])
  } else if (input !== undefined && input !== null) {
    throw new LogDrainInputError('The headers must be text or an object')
  }
  if (pairs.length > 20) throw new LogDrainInputError('At most 20 headers')
  const headers: Record<string, string> = {}
  for (const [name, value] of pairs) {
    if (!HEADER_NAME.test(name)) throw new LogDrainInputError(`"${name}" is not a header name`)
    if (RESERVED_HEADERS.has(name.toLowerCase())) {
      throw new LogDrainInputError(`The header ${name} is set by Socket and cannot be changed`)
    }
    if (!value || value.length > 4000 || /[\r\n\0]/.test(value)) {
      throw new LogDrainInputError(`The value of the header ${name} is empty or not usable`)
    }
    headers[name] = value
  }
  return headers
}

export function validateLogDrain(input: LogDrainInput) {
  const name = text(input.name)
  if (!name || name.length > 80) throw new LogDrainInputError('Give the destination a name')

  const kind = text(input.kind) as LogDrainKind
  if (!LOG_DRAIN_KINDS.includes(kind))
    throw new LogDrainInputError('Choose the kind of destination')

  let url: URL
  try {
    url = new URL(text(input.url))
  } catch {
    throw new LogDrainInputError('The address is not a web address')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new LogDrainInputError('The address must start with https:// or http://')
  }
  if (url.username || url.password) {
    throw new LogDrainInputError(
      'Put the user name and password in their own fields, not in the address'
    )
  }
  if (url.href.length > 2000) throw new LogDrainInputError('The address is too long')
  // The store has no login of its own: it must not become reachable through a destination
  const store = logStoreUrl()
  if (store && new URL(store).host === url.host) {
    throw new LogDrainInputError("That is the address of this server's own log store")
  }

  const headers = parseHeaders(input.headers)
  const username = text(input.username)
  const password = typeof input.password === 'string' ? input.password : ''
  if (username || password) {
    if (Object.keys(headers).some((header) => header.toLowerCase() === 'authorization')) {
      throw new LogDrainInputError(
        'Use either the user name and password or an Authorization header, not both'
      )
    }
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
  }

  const services = Array.isArray(input.services) ? input.services.map(text).filter(Boolean) : []
  if (services.some((service) => !SERVICE_NAME.test(service)) || services.length > 30) {
    throw new LogDrainInputError('The list of services is not usable')
  }

  return { name, kind, url: url.href, headers, services }
}

// ---------------------------------------------------------------------------
// What is sent
// ---------------------------------------------------------------------------

/** Nanoseconds since 1970 of a time such as 2026-12-27T00:00:00.123456789Z, as Loki wants it. */
export function toUnixNanos(time: string): string {
  const match = /^(.*?)(?:\.(\d+))?Z$/.exec(time)
  const seconds = match ? Math.floor(Date.parse(`${match[1]}Z`) / 1000) : NaN
  if (!Number.isFinite(seconds)) return `${BigInt(Date.now()) * 1_000_000n}`
  const nanos = (match![2] ?? '').padEnd(9, '0').slice(0, 9)
  return `${seconds}${nanos}`
}

/** A JSON list, one object per line. Most log tools take this as it is. */
export function toHttpBody(projectRef: string, lines: LogLine[]): string {
  return JSON.stringify(
    lines.map(({ time, service, level, message, fields }) => ({
      ...fields,
      timestamp: time,
      project: projectRef,
      service,
      level,
      message,
      source: 'socket',
    }))
  )
}

/** Loki's push format: lines grouped into streams by their labels. */
export function toLokiBody(projectRef: string, lines: LogLine[]): string {
  const streams = new Map<string, { stream: Record<string, string>; values: [string, string][] }>()
  for (const line of lines) {
    const key = `${line.service}\n${line.level}`
    let entry = streams.get(key)
    if (!entry) {
      entry = {
        stream: { job: 'socket', project: projectRef, service: line.service, level: line.level },
        values: [],
      }
      streams.set(key, entry)
    }
    entry.values.push([toUnixNanos(line.time), line.message])
  }
  return JSON.stringify({ streams: [...streams.values()] })
}

async function post(
  row: Pick<LogDrainRow, 'kind' | 'url' | 'headers' | 'project_ref'>,
  lines: LogLine[]
) {
  const body =
    row.kind === 'loki' ? toLokiBody(row.project_ref, lines) : toHttpBody(row.project_ref, lines)
  let response: Response
  try {
    response = await fetch(row.url, {
      method: 'POST',
      headers: { ...row.headers, 'Content-Type': 'application/json' },
      body,
      // A destination that sends Socket somewhere else would get the keys in the headers there
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } })?.cause
    throw new Error(
      `The destination could not be reached: ${cause?.code ?? cause?.message ?? (error as Error).message}`
    )
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      `The destination answered ${response.status} and points to another address. Enter the final address.`
    )
  }
  if (!response.ok) {
    const answer = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)
    throw new Error(`The destination answered ${response.status}${answer ? `: ${answer}` : ''}`)
  }
}

// ---------------------------------------------------------------------------
// Keeping destinations
// ---------------------------------------------------------------------------

export async function listLogDrains(projectRef: string): Promise<LogDrain[]> {
  await ensureTable()
  const { data, error } = await executeQuery<StoredRow>({
    query: `SELECT * FROM _socket_metadata.log_drains WHERE project_ref = $1 ORDER BY created_at`,
    parameters: [projectRef],
  })
  if (error) throw error
  return openRows(data).map(toPublic)
}

export async function createLogDrain(projectRef: string, input: LogDrainInput): Promise<LogDrain> {
  const drain = validateLogDrain(input)
  await ensureTable()
  const existing = await listLogDrains(projectRef)
  if (existing.length >= MAX_DRAINS_PER_PROJECT) {
    throw new LogDrainInputError(`A project can have ${MAX_DRAINS_PER_PROJECT} destinations`)
  }
  const id = crypto.randomUUID()
  const target: Target = {
    kind: drain.kind,
    url: drain.url,
    headers: drain.headers,
    services: drain.services,
  }
  const { data, error } = await executeQuery<StoredRow>({
    // It starts with the lines written from now on
    query: `
      INSERT INTO _socket_metadata.log_drains (project_ref, name, kind, url, services, cursor, id, target)
      VALUES ($1, $2, $3, $4, $5::text[], $6, $7::uuid, $8)
      RETURNING *`,
    parameters: [
      projectRef,
      drain.name,
      drain.kind,
      // An address can hold a key too, so what is readable here is only the server's name
      new URL(drain.url).origin,
      `{${drain.services.join(',')}}`,
      new Date().toISOString(),
      id,
      storeSecret(JSON.stringify(target), targetPurpose({ id, project_ref: projectRef })),
    ],
  })
  if (error) throw error
  return toPublic(openRow(data![0])!)
}

export async function setLogDrainEnabled(projectRef: string, id: string, enabled: boolean) {
  await ensureTable()
  const { data, error } = await executeQuery<StoredRow>({
    // Turned on again, it continues with new lines and does not send the pause afterwards
    query: `
      UPDATE _socket_metadata.log_drains
      SET enabled = $3, last_error = NULL,
          cursor = CASE WHEN $3 AND NOT enabled THEN $4 ELSE cursor END
      WHERE project_ref = $1 AND id = $2::uuid
      RETURNING *`,
    parameters: [projectRef, id, enabled, new Date().toISOString()],
  })
  if (error) throw error
  const row = openRows(data)[0]
  return row ? toPublic(row) : null
}

export async function deleteLogDrain(projectRef: string, id: string) {
  await ensureTable()
  const { data, error } = await executeQuery<{ id: string }>({
    query: `DELETE FROM _socket_metadata.log_drains WHERE project_ref = $1 AND id = $2::uuid RETURNING id`,
    parameters: [projectRef, id],
  })
  if (error) throw error
  return (data ?? []).length > 0
}

async function getRow(projectRef: string, id: string) {
  await ensureTable()
  const { data, error } = await executeQuery<StoredRow>({
    query: `SELECT * FROM _socket_metadata.log_drains WHERE project_ref = $1 AND id = $2::uuid`,
    parameters: [projectRef, id],
  })
  if (error) throw error
  return openRows(data)[0] ?? null
}

/** Sends one line that says it is a test. Returns what went wrong, or null. */
export async function testLogDrain(
  projectRef: string,
  id: string
): Promise<string | null | undefined> {
  const row = await getRow(projectRef, id)
  if (!row) return undefined
  const time = new Date().toISOString()
  try {
    await post(row, [
      {
        id: 'test',
        time,
        service: 'studio',
        level: 'info',
        message: `Test line from Socket for the destination "${row.name}"`,
        fields: { test: 'true' },
      },
    ])
    return null
  } catch (error) {
    return (error as Error).message
  }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function sendNewLines(row: LogDrainRow, now: number) {
  const until = new Date(now - SETTLE_MS).toISOString()
  const earliest = new Date(now - MAX_CATCH_UP_MS).toISOString()
  let cursor = row.cursor && row.cursor > earliest ? row.cursor : earliest
  let sent = 0
  let failure: string | null = null

  for (let batch = 0; batch < BATCHES_PER_RUN; batch++) {
    const lines = await queryLogsAfter(
      { projectRef: row.project_ref, services: row.services, after: cursor, until },
      BATCH
    )
    if (lines.length === 0) break
    try {
      await post(row, lines)
    } catch (error) {
      failure = (error as Error).message
      break
    }
    cursor = lines[lines.length - 1].time
    sent += lines.length
    if (lines.length < BATCH) break
  }

  if (sent === 0 && failure === null && row.last_error === null && cursor === row.cursor) return
  const { error } = await executeQuery({
    query: `
      UPDATE _socket_metadata.log_drains
      SET cursor = $2, last_error = $3, lines_sent = lines_sent + $4,
          last_sent_at = CASE WHEN $4 > 0 THEN now() ELSE last_sent_at END
      WHERE id = $1::uuid`,
    parameters: [row.id, cursor, failure, sent],
  })
  if (error) throw error
}

const shared = globalThis as unknown as { __socketLogDrainsRunning?: boolean }

/** Called every few seconds by the scheduler. One run at a time. */
export async function runLogDrains(now = Date.now()) {
  if (!logStoreUrl() || shared.__socketLogDrainsRunning) return
  shared.__socketLogDrainsRunning = true
  try {
    await ensureTable()
    const { data, error } = await executeQuery<StoredRow>({
      query: `SELECT * FROM _socket_metadata.log_drains WHERE enabled ORDER BY created_at`,
    })
    if (error) throw error
    for (const row of openRows(data)) {
      await sendNewLines(row, now).catch((failure) =>
        console.error(`Could not send logs to the destination "${row.name}":`, failure?.message)
      )
    }
  } catch (error) {
    // The table could not be made or read, for example while the database restarts
    readyFor = null
    throw error
  } finally {
    shared.__socketLogDrainsRunning = false
  }
}
