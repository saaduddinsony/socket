// What a server function, a secret and a schedule may look like. Pure checks, shared by
// the dashboard routes and the admin API, so both refuse the same things with the same words.

import parser from 'cron-parser'

export class FunctionInputError extends Error {
  constructor(message: string) {
    super(message)
    // The contract routes answer 400 for this name
    this.name = 'ContractInputError'
  }
}

/** The same rule as functions-runtime/main/lib.js, which refuses anything else */
export const SLUG_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/
/** Names that are pages or routes next to a function's own */
export const RESERVED_SLUGS = ['new', 'secrets', 'runtime', 'logs', 'status', 'items']
export const RESERVED_ENV = /^(SUPABASE_|SOCKET_|SB_|DENO_)/

export const MAX_FILES = 100
export const MAX_FILE_BYTES = 512 * 1024
export const MAX_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_SECRETS = 200
export const MAX_SECRET_BYTES = 32 * 1024

export const DEFAULT_ENTRYPOINT = 'index.ts'

export type FunctionFiles = Record<string, string>

export function assertSlug(slug: unknown): string {
  if (typeof slug !== 'string' || !SLUG_PATTERN.test(slug)) {
    throw new FunctionInputError(
      'A function name starts with a letter and has up to 63 letters, digits, "-" and "_"'
    )
  }
  if (RESERVED_SLUGS.includes(slug.toLowerCase())) {
    throw new FunctionInputError(`"${slug}" is a name Socket uses itself. Choose another one.`)
  }
  return slug
}

export function isSafeFilePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 200) return false
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false
  return path
    .split('/')
    .every((part) => /^[A-Za-z0-9._@+-]+$/.test(part) && part !== '.' && part !== '..')
}

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|mts)$/

export function assertFiles(files: unknown, entrypoint: string): FunctionFiles {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new FunctionInputError('Send the files of the function as { "path": "content" }')
  }
  const entries = Object.entries(files as Record<string, unknown>)
  if (entries.length === 0) throw new FunctionInputError('A function needs at least one file')
  if (entries.length > MAX_FILES) {
    throw new FunctionInputError(`A function can have up to ${MAX_FILES} files`)
  }
  let total = 0
  for (const [path, content] of entries) {
    if (!isSafeFilePath(path)) {
      throw new FunctionInputError(
        `"${path}" is not a usable file path. Use letters, digits, ".", "_", "-" and "/" for folders.`
      )
    }
    if (typeof content !== 'string') throw new FunctionInputError(`"${path}" has no text content`)
    const bytes = Buffer.byteLength(content)
    if (bytes > MAX_FILE_BYTES) {
      throw new FunctionInputError(`"${path}" is larger than ${MAX_FILE_BYTES / 1024} KB`)
    }
    total += bytes
  }
  if (total > MAX_TOTAL_BYTES) {
    throw new FunctionInputError(
      `The files are larger than ${MAX_TOTAL_BYTES / 1024 / 1024} MB together`
    )
  }
  if (!(entrypoint in (files as object))) {
    throw new FunctionInputError(`The start file "${entrypoint}" is not among the files`)
  }
  return files as FunctionFiles
}

export function assertEntrypoint(entrypoint: unknown): string {
  if (entrypoint === undefined || entrypoint === null || entrypoint === '')
    return DEFAULT_ENTRYPOINT
  if (!isSafeFilePath(entrypoint) || !CODE_FILE.test(entrypoint)) {
    throw new FunctionInputError('The start file must be a TypeScript or JavaScript file')
  }
  return entrypoint
}

export function assertSecretName(name: unknown): string {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
    throw new FunctionInputError(
      'A secret name has letters, digits and "_" and does not start with a digit'
    )
  }
  if (RESERVED_ENV.test(name)) {
    throw new FunctionInputError(
      `"${name}" is set by Socket. Names starting with SUPABASE_, SOCKET_, SB_ or DENO_ are taken.`
    )
  }
  return name
}

export function assertSecretValue(name: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FunctionInputError(`The secret "${name}" has no value`)
  }
  if (Buffer.byteLength(value) > MAX_SECRET_BYTES) {
    throw new FunctionInputError(
      `The secret "${name}" is larger than ${MAX_SECRET_BYTES / 1024} KB`
    )
  }
  return value
}

/** A five-field cron line in UTC, at most once a minute */
export function assertCron(cron: unknown): string {
  const text = typeof cron === 'string' ? cron.trim().replace(/\s+/g, ' ') : ''
  if (text.split(' ').length !== 5) {
    throw new FunctionInputError(
      'A schedule has five fields: minute, hour, day of month, month and day of week'
    )
  }
  try {
    parser.parseExpression(text, { tz: 'UTC' })
  } catch {
    throw new FunctionInputError(`"${text}" is not a schedule Socket can read`)
  }
  return text
}

/**
 * The latest time at or before `now` that the schedule names, or null when the
 * line cannot be read.
 */
export function lastDueTime(cron: string, now: Date): Date | null {
  try {
    // One millisecond later, so that a tick exactly on the minute counts that minute
    const interval = parser.parseExpression(cron, {
      tz: 'UTC',
      currentDate: new Date(now.getTime() + 1),
    })
    return interval.prev().toDate()
  } catch {
    return null
  }
}

export function nextDueTime(cron: string, now: Date): Date | null {
  try {
    return parser.parseExpression(cron, { tz: 'UTC', currentDate: now }).next().toDate()
  } catch {
    return null
  }
}

/** Whether a schedule that last ran at `lastRun` (or was made then) has a run to do */
export function isScheduleDue(cron: string, lastRun: Date, now: Date): boolean {
  const due = lastDueTime(cron, now)
  return due !== null && due.getTime() > lastRun.getTime()
}

export type LogLine = {
  slug: string
  kind: 'log' | 'request' | 'boot' | 'shutdown' | 'error'
  level: 'debug' | 'info' | 'warning' | 'error'
  message: string
  status: number | null
  duration_ms: number | null
  execution_id: string | null
  at: string
}

const KINDS = ['log', 'request', 'boot', 'shutdown', 'error']
const LEVELS = ['debug', 'info', 'warning', 'error']
export const MAX_LOG_LINES_PER_REQUEST = 500
export const MAX_LOG_MESSAGE = 8000

/** Log lines come from the runtime container. Anything that is not a log line is left out. */
export function cleanLogLines(input: unknown, now = new Date()): LogLine[] {
  if (!Array.isArray(input)) return []
  const lines: LogLine[] = []
  for (const raw of input.slice(0, MAX_LOG_LINES_PER_REQUEST)) {
    if (!raw || typeof raw !== 'object') continue
    const line = raw as Record<string, unknown>
    if (typeof line.slug !== 'string' || !SLUG_PATTERN.test(line.slug)) continue
    if (typeof line.message !== 'string') continue
    const at = typeof line.at === 'string' ? new Date(line.at) : now
    const integer = (value: unknown, max: number) =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max
        ? Math.round(value)
        : null
    lines.push({
      slug: line.slug,
      kind: (KINDS.includes(line.kind as string) ? line.kind : 'log') as LogLine['kind'],
      level: (LEVELS.includes(line.level as string) ? line.level : 'info') as LogLine['level'],
      message: line.message.slice(0, MAX_LOG_MESSAGE),
      status: integer(line.status, 999),
      duration_ms: integer(line.duration_ms, 86_400_000),
      execution_id:
        typeof line.execution_id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(line.execution_id)
          ? line.execution_id
          : null,
      at: Number.isNaN(at.getTime()) ? now.toISOString() : at.toISOString(),
    })
  }
  return lines
}
