// The log store behind the Logs page (VictoriaLogs, the `logs` service).
//
// The helper writes to it, with secrets already removed. Studio is the only reader, and
// every route that reads sits behind the dashboard login. A request never chooses the
// project: it comes from the address of the route, and every query is limited to it.

import { assertSelfHosted } from './util'

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

export type LogLine = {
  id: string
  time: string
  message: string
  service: string
  level: LogLevel
  fields: Record<string, string>
}

// Addresses and e-mail addresses, masked for members below Developer whatever the server's PII
// setting says. Connection logs carry a client address (host=…), so a view-only member sees that a
// connection happened without learning from where or by whom.
const EMAIL = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g
const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b/g
// Only an address that contains "::", so a clock time (HH:MM:SS, single colons) is never touched.
const IPV6 = /[0-9a-fA-F:]*::[0-9a-fA-F:.]*[0-9a-fA-F]/g
function maskText(text: string): string {
  return text
    .replace(IPV6, '[address]')
    .replace(EMAIL, '$1***@$2')
    .replace(IPV4, '$1.$2.x.x')
}

/** A log line with its addresses and e-mails masked, for a member who may not see them. */
export function maskPersonal(line: LogLine): LogLine {
  const fields: Record<string, string> = {}
  for (const [key, value] of Object.entries(line.fields)) fields[key] = maskText(value)
  return { ...line, message: maskText(line.message), fields }
}

export type LogFilter = {
  projectRef: string
  services?: string[]
  levels?: string[]
  search?: string
  /** ISO times */
  from: string
  to: string
  /** Only lines older than this one's time, as the store gave it (to the nanosecond) */
  before?: string
}

export type LogBucket = { time: string; total: number; errors: number; warnings: number }

export type LogsStatus = {
  available: boolean
  collecting: boolean
  retentionDays: number
  reason?: string
  /** What is missing although logs are kept */
  note?: string
}

export class LogsNotAvailableError extends Error {
  constructor(message = LOGS_NOT_SET_UP) {
    super(message)
    this.name = 'LogsNotAvailableError'
  }
}

export const LOGS_NOT_SET_UP =
  'Logs are not available on this server: the log service is not part of this install. It comes with docker-compose.yml from Socket 0.10.0 on.'
export const LOGS_NOT_ANSWERING =
  'The log service is not answering. Check that the `logs` container is running: docker compose ps logs'

const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/
const NANO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/
const HIDDEN_FIELDS = new Set([
  '_stream',
  '_stream_id',
  '_time',
  '_msg',
  'project',
  'service',
  'level',
])

export function logStoreUrl() {
  return (process.env.SOCKET_LOGS_URL || '').replace(/\/+$/, '')
}

export function logRetentionDays() {
  const days = Number(process.env.SOCKET_LOG_RETENTION_DAYS)
  return Number.isFinite(days) && days > 0 ? days : 7
}

export function isLogCollectionOn() {
  return !/^(off|false|0|no)$/i.test(process.env.SOCKET_LOGS || '')
}

/** A value inside a query, quoted so that nothing in it can end the quote. */
export function quote(value: string) {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')}"`
}

function assertTime(value: string, name: string) {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) throw new Error(`${name} is not a time`)
  return new Date(time)
}

/** The filter part of a query. The project always comes first and cannot be left out. */
export function buildLogFilter({ projectRef, services, levels, search, before }: LogFilter) {
  if (!/^[a-z0-9-]{1,40}$/.test(projectRef)) throw new Error('That is not a project ID')
  const parts = [`project:=${quote(projectRef)}`]
  if (before) {
    if (!NANO_TIME.test(before)) {
      throw new Error('before is not a time')
    }
    parts.push(`_time:<${before}`)
  }

  const wantedServices = (services ?? []).filter((name) => SERVICE_NAME.test(name))
  if (wantedServices.length > 0) parts.push(`service:in(${wantedServices.map(quote).join(',')})`)

  const wantedLevels = (levels ?? []).filter((level): level is LogLevel =>
    (LOG_LEVELS as readonly string[]).includes(level)
  )
  if (wantedLevels.length > 0) parts.push(`level:in(${wantedLevels.map(quote).join(',')})`)

  const text = (search ?? '').trim().slice(0, 500)
  // Every word has to be in the line, in any order and any case
  for (const word of text.split(/\s+/).filter(Boolean).slice(0, 10)) {
    parts.push(`~${quote(`(?i)${escapeRegex(word)}`)}`)
  }
  return parts.join(' ')
}

function escapeRegex(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function ask(path: string, params: Record<string, string>) {
  const base = logStoreUrl()
  if (!base) throw new LogsNotAvailableError()
  let response: Response
  try {
    response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(25_000),
    })
  } catch {
    throw new LogsNotAvailableError(LOGS_NOT_ANSWERING)
  }
  const text = await response.text()
  if (!response.ok)
    throw new Error(`The log service answered ${response.status}: ${text.slice(0, 300)}`)
  return text
}

function toLine(row: Record<string, string>): LogLine {
  const fields: Record<string, string> = {}
  for (const [name, value] of Object.entries(row)) {
    if (!HIDDEN_FIELDS.has(name) && value !== '') fields[name] = value
  }
  const level = (LOG_LEVELS as readonly string[]).includes(row.level)
    ? (row.level as LogLevel)
    : 'info'
  return {
    id: `${row._stream_id ?? ''}-${row._time}`,
    time: row._time,
    message: row._msg ?? '',
    service: row.service ?? '',
    level,
    fields,
  }
}

/** The newest lines that match, newest first. */
export async function queryLogs(filter: LogFilter, limit = 100): Promise<LogLine[]> {
  assertSelfHosted()
  const from = assertTime(filter.from, 'from')
  const to = assertTime(filter.to, 'to')
  const count = Math.min(Math.max(Math.trunc(limit) || 100, 1), 1000)
  const text = await ask('/select/logsql/query', {
    query: `${buildLogFilter(filter)} | sort by (_time desc) | limit ${count}`,
    start: from.toISOString(),
    end: to.toISOString(),
  })
  const lines: LogLine[] = []
  for (const row of text.split('\n')) {
    if (!row.trim()) continue
    try {
      lines.push(toLine(JSON.parse(row)))
    } catch {
      // not a row
    }
  }
  return lines
}

/** The oldest lines after a point in time, oldest first. For sending lines on, in order. */
export async function queryLogsAfter(
  {
    projectRef,
    services,
    after,
    until,
  }: { projectRef: string; services?: string[]; after: string; until: string },
  limit = 1000
): Promise<LogLine[]> {
  assertSelfHosted()
  if (!NANO_TIME.test(after)) throw new Error('after is not a time')
  const filter = buildLogFilter({ projectRef, services, from: after, to: until })
  const text = await ask('/select/logsql/query', {
    query: `${filter} _time:>${after} | sort by (_time) | limit ${Math.min(Math.max(limit, 1), 5000)}`,
    start: new Date(Date.parse(after.replace(/\.\d+Z$/, 'Z'))).toISOString(),
    end: assertTime(until, 'until').toISOString(),
  })
  const lines: LogLine[] = []
  for (const row of text.split('\n')) {
    if (!row.trim()) continue
    try {
      lines.push(toLine(JSON.parse(row)))
    } catch {
      // not a row
    }
  }
  return lines
}

const STEPS = [10, 30, 60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600]

/** A step that gives about 60 bars for the period. */
export function chartStepSeconds(from: Date, to: Date) {
  const wanted = (to.getTime() - from.getTime()) / 1000 / 60
  return STEPS.find((step) => step >= wanted) ?? STEPS[STEPS.length - 1]
}

/** How many lines there were over time, with errors and warnings counted apart. */
export async function queryLogChart(
  filter: LogFilter
): Promise<{ step: number; buckets: LogBucket[] }> {
  assertSelfHosted()
  const from = assertTime(filter.from, 'from')
  const to = assertTime(filter.to, 'to')
  const step = chartStepSeconds(from, to)
  const text = await ask('/select/logsql/hits', {
    query: buildLogFilter(filter),
    start: from.toISOString(),
    end: to.toISOString(),
    step: `${step}s`,
    field: 'level',
  })
  const parsed = JSON.parse(text) as {
    hits?: { fields?: { level?: string }; timestamps?: string[]; values?: number[] }[]
  }
  const byTime = new Map<number, LogBucket>()
  const first = Math.floor(from.getTime() / 1000 / step) * step
  for (let time = first; time * 1000 < to.getTime(); time += step) {
    byTime.set(time, {
      time: new Date(time * 1000).toISOString(),
      total: 0,
      errors: 0,
      warnings: 0,
    })
  }
  for (const series of parsed.hits ?? []) {
    const level = series.fields?.level
    series.timestamps?.forEach((timestamp, index) => {
      const bucket = byTime.get(Math.floor(Date.parse(timestamp) / 1000))
      const value = series.values?.[index] ?? 0
      if (!bucket) return
      bucket.total += value
      if (level === 'error') bucket.errors += value
      if (level === 'warn') bucket.warnings += value
    })
  }
  return { step, buckets: [...byTime.values()] }
}

/** How many error lines each service of each project wrote in the last minutes. */
export async function queryErrorCounts(
  minutes = 10
): Promise<{ project: string; service: string; errors: number }[]> {
  assertSelfHosted()
  const text = await ask('/select/logsql/query', {
    query: `level:="error" _time:${Math.max(1, Math.floor(minutes))}m | stats by (project, service) count() errors`,
  })
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { project?: string; service?: string; errors?: string })
    .filter((row) => row.project && row.service)
    .map((row) => ({
      project: row.project!,
      service: row.service!,
      errors: Number(row.errors) || 0,
    }))
}

/** The services that wrote anything for this project in the period. */
export async function queryLogServices(filter: LogFilter): Promise<string[]> {
  assertSelfHosted()
  const from = assertTime(filter.from, 'from')
  const to = assertTime(filter.to, 'to')
  const text = await ask('/select/logsql/field_values', {
    query: buildLogFilter({ ...filter, services: [], levels: [], search: '' }),
    field: 'service',
    start: from.toISOString(),
    end: to.toISOString(),
  })
  const parsed = JSON.parse(text) as { values?: { value: string }[] }
  return (parsed.values ?? []).map((entry) => entry.value).sort()
}

/** The services of a project on a joined server write their logs there, out of the collector's reach. */
export const LOGS_ON_ANOTHER_SERVER =
  'This project runs on another server, so only the lines of the API gateway are kept here. What its database, Auth, Data API and Storage wrote is on that server: docker logs socket-<project>-<service>.'

export async function logsStatus({ onJoinedServer = false } = {}): Promise<LogsStatus> {
  const retentionDays = logRetentionDays()
  const collecting = isLogCollectionOn()
  const base = logStoreUrl()
  if (!base) return { available: false, collecting, retentionDays, reason: LOGS_NOT_SET_UP }
  try {
    const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error(String(response.status))
    return {
      available: true,
      collecting,
      retentionDays,
      ...(onJoinedServer && { note: LOGS_ON_ANOTHER_SERVER }),
    }
  } catch {
    return { available: false, collecting, retentionDays, reason: LOGS_NOT_ANSWERING }
  }
}

/** The containers behind each kind of log an MCP client can ask for. */
export function mcpLogServices(kind: string): string[] {
  switch (kind) {
    case 'api':
      return ['kong', 'rest']
    case 'postgres':
      return ['db']
    case 'auth':
      return ['auth']
    case 'storage':
      return ['storage', 'imgproxy']
    case 'realtime':
      return ['realtime']
    default:
      // Socket has no Edge Functions and no branch actions to report on
      return []
  }
}
