// Turns one line a container wrote into the record that is kept in the log store.
// Secrets are removed here, before a line leaves the helper, so the store, the dashboard
// and anything logs are sent on to only ever see the cleaned text.

import { COPY_ID } from './copies.mjs'

export const REMOVED = '[removed]'

const MAX_MESSAGE = 8000
const MAX_VALUE = 2000
const MAX_FIELDS = 30

const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi
const SQL_PASSWORD = /\bPASSWORD\s+(?:'[^']*'|"[^"]*")/gi
const VENDOR_KEYS =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sb_secret_[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})/g
// name=value, as in an address or a form
const NAMED_PARAM =
  /\b(apikey|api_key|access_token|refresh_token|id_token|provider_token|token|token_hash|password|passwd|pwd|secret|client_secret|signature|sig|otp|x-amz-signature|x-amz-credential|x-amz-security-token)=([^\s&"',;)]+)/gi
// A sign-in code handed back in an address. "code=400" in other places is not a secret.
const CODE_PARAM = /([?&](?:code|code_verifier|state)=)([^\s&"',;)]+)/gi
// name: value and "name":"value", as in headers and JSON
const NAMED_FIELD =
  /(["']?\b(?:apikey|api_key|access_token|refresh_token|id_token|provider_token|password|passwd|secret|client_secret|authorization|cookie|set-cookie|x-api-key)\b["']?\s*:\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}]+)/gi

const EMAIL = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g
const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b/g

const SECRET_NAME =
  /pass|secret|token|apikey|api_key|authorization|cookie|jwt|credential|signature/i
const SECRET_ENV_NAME = /SECRET|PASSWORD|PASSWD|TOKEN|_KEY$|APIKEY|^KEY_|ENC_KEY|PRIVATE/

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The values of a container's settings that are secrets, taken from the names of the
 * settings. A line that repeats one of them has it removed, whatever its shape.
 * @param {string[]} env  `NAME=value` pairs
 */
export function secretValuesFromEnv(env = []) {
  const values = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length < 8) return
    if (/^(true|false|\d+(\.\d+)?)$/i.test(trimmed)) return
    values.add(trimmed)
  }
  for (const pair of env) {
    const at = pair.indexOf('=')
    if (at < 1) continue
    const name = pair.slice(0, at)
    const value = pair.slice(at + 1)
    // The password inside an address such as postgres://user:password@host
    for (const match of value.matchAll(/:\/\/[^\s:/@]+:([^\s@/]+)@/g)) {
      add(match[1])
      try {
        add(decodeURIComponent(match[1]))
      } catch {
        // not URL encoded
      }
    }
    if (!SECRET_ENV_NAME.test(name)) continue
    // A setting that holds an address or a file path is not itself the secret
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith('/')) continue
    add(value)
  }
  return values
}

/** One pattern for all known secret values, longest first so that none is cut in half. */
export function knownSecretsPattern(values) {
  const list = [...values].filter(Boolean).sort((a, b) => b.length - a.length)
  if (list.length === 0) return null
  return new RegExp(list.map(escapeRegExp).join('|'), 'g')
}

/**
 * Removes secrets from a piece of text.
 * @param {string} text
 * @param {{known?: RegExp | null, hidePersonal?: boolean}} [options]
 */
export function redact(text, { known = null, hidePersonal = false } = {}) {
  if (typeof text !== 'string' || text === '') return text
  let out = text
  if (known) out = out.replace(known, REMOVED)
  out = out
    .replace(JWT, REMOVED)
    .replace(AUTH_SCHEME, `$1 ${REMOVED}`)
    .replace(URL_PASSWORD, `$1:${REMOVED}@`)
    .replace(SQL_PASSWORD, `PASSWORD '${REMOVED}'`)
    .replace(VENDOR_KEYS, REMOVED)
    .replace(NAMED_PARAM, `$1=${REMOVED}`)
    .replace(CODE_PARAM, `$1${REMOVED}`)
    .replace(NAMED_FIELD, `$1${REMOVED}`)
  if (hidePersonal) {
    out = out.replace(EMAIL, '$1***@$2').replace(IPV4, '$1.$2.x.x')
  }
  return out
}

const LEVELS = ['debug', 'info', 'warn', 'error']
const PINO = { 10: 'debug', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'error' }

/** @returns {'debug' | 'info' | 'warn' | 'error' | undefined} */
export function normalizeLevel(value) {
  if (typeof value === 'number') return PINO[value]
  if (typeof value !== 'string') return undefined
  const level = value.trim().toLowerCase()
  if (LEVELS.includes(level)) return level
  if (level === 'warning' || level === 'notice') return level === 'notice' ? 'info' : 'warn'
  if (['fatal', 'panic', 'critical', 'crit', 'alert', 'emerg', 'err'].includes(level))
    return 'error'
  if (['log', 'information', 'statement', 'detail', 'hint', 'context'].includes(level))
    return 'info'
  if (level === 'trace' || /^debug\d$/.test(level)) return 'debug'
  return undefined
}

const levelForStatus = (status) => (status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info')

// 172.18.0.1 - - [27/Dec/2026:00:00:00 +0000] "GET /rest/v1/x HTTP/1.1" 200 12 "-" "curl/8"
const ACCESS_LINE =
  /^(\S+) \S+ \S+ \[[^\]]+\] "([A-Z]+) (\S+) HTTP\/[\d.]+" (\d{3}) (\d+|-)(?: "[^"]*" "([^"]*)")?/
const NGINX_ERROR = /^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d \[(\w+)\] /
const POSTGRES_LEVEL =
  /\b(DEBUG\d?|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|STATEMENT|DETAIL|HINT|CONTEXT): {1,2}/
const BRACKET_LEVEL =
  /\[(debug|info|notice|warn|warning|error|err|crit|critical|fatal|alert|emerg)\]/i
const KEY_LEVEL = /\blevel=(\w+)/i
const WORD_LEVEL =
  /(?:^|[\s[(:/])(DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL|PANIC)(?=[\s\]):/]|$)/

function levelFromText(text) {
  const start = text.slice(0, 300)
  const match =
    NGINX_ERROR.exec(start) ||
    BRACKET_LEVEL.exec(start) ||
    KEY_LEVEL.exec(start) ||
    POSTGRES_LEVEL.exec(start) ||
    WORD_LEVEL.exec(start)
  return match ? normalizeLevel(match[1]) : undefined
}

// Requests of the dashboard that say nothing about an app: reading the logs themselves
// (every search would otherwise add lines that contain the search), and its own files.
const DASHBOARD_NOISE =
  /^\/(api\/platform\/projects\/[^/]+\/logs(\/|$)|_next\/(static|image)\/|monaco-editor\/|favicon\/|img\/)/

/** A gateway line that is not worth keeping. Failed requests and changes are always kept. */
export function isDashboardNoise(method, path, status) {
  return method === 'GET' && status < 400 && DASHBOARD_NOISE.test(path)
}

/**
 * The project a gateway request belongs to, read from its address: its internal ID, or an ID
 * people gave it, which `aliases` leads to the internal one.
 * @param {string | undefined} path
 * @param {Map<string, string>} [aliases]
 */
export function projectFromPath(path, aliases) {
  const match = /^\/projects\/([a-z][a-z0-9-]{1,62})\//.exec(path || '')
  if (!match) return undefined
  return aliases?.get(match[1]) ?? (/^[a-z]{20}$/.test(match[1]) ? match[1] : undefined)
}

const pathOnly = (address) => {
  const at = address.indexOf('?')
  return at < 0 ? address : address.slice(0, at)
}

function scalar(value) {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

/** Fields of a JSON log line that are worth keeping. Headers and bodies are never kept. */
function fieldsFromJson(object) {
  const fields = {}
  const put = (name, value) => {
    const text = scalar(value)
    if (text === undefined || text === '') return
    if (Object.keys(fields).length >= MAX_FIELDS) return
    fields[name] = SECRET_NAME.test(name) ? REMOVED : text
  }
  for (const [name, value] of Object.entries(object)) {
    if (['level', 'msg', 'message', 'time', 'timestamp', 'ts', '@timestamp', 'v'].includes(name))
      continue
    if (name === 'headers' || name === 'body' || name === 'rawBody') continue
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // One level down, for the request, response and error objects that loggers nest
      for (const [inner, innerValue] of Object.entries(value)) {
        if (inner === 'headers' || inner === 'body' || inner === 'rawBody') continue
        put(`${name}.${inner}`, innerValue)
      }
      continue
    }
    put(name, value)
  }
  return fields
}

function messageFromJson(object, fields) {
  const message = scalar(object.msg) ?? scalar(object.message) ?? scalar(object.event)
  const method = fields.method ?? fields['req.method'] ?? fields['request.method']
  const path = fields.path ?? fields.url ?? fields['req.url'] ?? fields['request.path']
  const status =
    fields.status ?? fields.statusCode ?? fields['res.statusCode'] ?? fields['response.status']
  const request = method && path ? `${method} ${path}${status ? ` ${status}` : ''}` : ''
  const error = scalar(object.error) ?? fields['err.message'] ?? fields['error.message']
  const parts = [message]
  if (request && !(message && path && message.includes(path))) parts.push(request)
  if (error && error !== message) parts.push(error)
  return parts.filter(Boolean).join(' | ')
}

/**
 * @param {object} input
 * @param {string} input.line       what the container wrote, without Docker's timestamp
 * @param {string} input.service    kong, db, auth, rest, storage, realtime, studio, ...
 * @param {string} input.project    'default' or a project ID
 * @param {string} input.time       RFC 3339 time from Docker
 * @param {'stdout' | 'stderr'} input.stream
 * @param {string} [input.previousLevel]  level of the line before, for lines that continue it
 * @param {{known?: RegExp | null, hidePersonal?: boolean, aliases?: Map<string, string>}} [input.options]
 * @returns {Record<string, string> | null}  null for a line that is not kept
 */
export function buildRecord({ line, service, project, time, stream, previousLevel, options }) {
  const raw = line.replace(/\u001b\[[0-9;]*m/g, '').replace(/[\r\n]+$/, '')
  if (raw.trim() === '') return null

  // With connection logging on, Postgres writes a "connection received" line (and sometimes
  // "incomplete startup packet") for every probe, including the health check that runs every few
  // seconds. Those carry no user and would bury the real connection records, so drop them; the
  // useful line, "connection authorized" (with the user, database and application), is kept, as is
  // the matching "disconnection".
  if (
    (service === 'db' || service.startsWith('db-')) &&
    /\b(connection received:|incomplete startup packet)/.test(raw)
  ) {
    return null
  }

  let message = raw
  let level
  let fields = {}
  let recordProject = project

  if (raw[0] === '{') {
    try {
      const object = JSON.parse(raw)
      if (object && typeof object === 'object' && !Array.isArray(object)) {
        fields = fieldsFromJson(object)
        level = normalizeLevel(object.level ?? object.severity ?? object.lvl)
        message = messageFromJson(object, fields) || raw
        const status = Number(fields.status ?? fields.statusCode ?? fields['res.statusCode'] ?? NaN)
        if (!level && status >= 100) level = levelForStatus(status)
        // A logger that reports a failed request as information
        if (level === 'info' && status >= 400) level = levelForStatus(status)
      }
    } catch {
      // Not JSON after all: kept as text
    }
  } else {
    const access = ACCESS_LINE.exec(raw)
    if (access) {
      const [, client, method, address, status, bytes, agent] = access
      const path = pathOnly(address)
      if (service === 'kong' && isDashboardNoise(method, path, Number(status))) return null
      fields = { client, method, path, status }
      if (bytes !== '-') fields.bytes = bytes
      if (agent && agent !== '-') fields.user_agent = agent
      level = levelForStatus(Number(status))
      message = `${method} ${address} ${status}`
      if (service === 'kong') recordProject = projectFromPath(path, options?.aliases) ?? project
    } else {
      level = levelFromText(raw)
      // A line that starts with white space continues the one before (a query, a stack trace)
      if (!level && /^\s/.test(raw) && previousLevel) level = previousLevel
    }
  }

  const clean = (text) => redact(text, options)
  const record = {}
  for (const [name, value] of Object.entries(fields)) {
    const cleaned = clean(value)
    record[name.replace(/[^A-Za-z0-9_.-]/g, '_')] =
      cleaned.length > MAX_VALUE ? `${cleaned.slice(0, MAX_VALUE)}…` : cleaned
  }
  const cleanedMessage = clean(message)
  // Set last, so that a field of the line can never replace them
  record._time = time
  record._msg =
    cleanedMessage.length > MAX_MESSAGE
      ? `${cleanedMessage.slice(0, MAX_MESSAGE)}…`
      : cleanedMessage
  record.project = recordProject
  record.service = service
  record.level = level ?? 'info'
  record.stream = stream
  return record
}

/**
 * Splits Docker's log stream (8 byte header, then the text) into lines as it arrives.
 * A frame can end in the middle of a line and a chunk in the middle of a frame.
 */
export class LogStreamReader {
  /** @param {(entry: {stream: 'stdout' | 'stderr', time: string, line: string}) => void} onLine */
  constructor(onLine) {
    this.onLine = onLine
    this.pending = Buffer.alloc(0)
    this.partial = { stdout: '', stderr: '' }
  }

  push(chunk) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
    let offset = 0
    while (offset + 8 <= this.pending.length) {
      const kind = this.pending[offset]
      const size = this.pending.readUInt32BE(offset + 4)
      if (kind > 2 || this.pending[offset + 1] !== 0) {
        // Not Docker's framing (a container with a terminal): take the rest as plain text
        this.text('stdout', this.pending.subarray(offset).toString('utf8'))
        offset = this.pending.length
        break
      }
      if (offset + 8 + size > this.pending.length) break
      const text = this.pending.subarray(offset + 8, offset + 8 + size).toString('utf8')
      this.text(kind === 2 ? 'stderr' : 'stdout', text)
      offset += 8 + size
    }
    this.pending = this.pending.subarray(offset)
  }

  text(stream, text) {
    const lines = (this.partial[stream] + text).split('\n')
    this.partial[stream] = lines.pop() ?? ''
    // A line without an end that keeps growing is cut, so that memory stays bounded
    if (this.partial[stream].length > 256 * 1024) {
      lines.push(this.partial[stream])
      this.partial[stream] = ''
    }
    for (const entry of lines) this.emit(stream, entry)
  }

  emit(stream, entry) {
    // With timestamps=1 every line starts with the time Docker received it
    const space = entry.indexOf(' ')
    const time = space > 0 ? entry.slice(0, space) : ''
    if (!/^\d{4}-\d\d-\d\dT/.test(time)) return
    this.onLine({ stream, time, line: entry.slice(space + 1) })
  }
}

/** Which service and project a container name stands for, or null for one that is not followed. */
export function containerIdentity(name, prefix = 'default-') {
  const clean = name.replace(/^\//, '')
  const stack = /^socket-([a-z]{20})-([a-z0-9-]+)$/.exec(clean)
  // A read copy is no project. Studio looks after it, and starts and stops it as part of that
  if (stack && COPY_ID.test(stack[1])) return null
  const service =
    stack?.[2] ??
    (clean.startsWith(prefix) && clean.length > prefix.length ? clean.slice(prefix.length) : null)
  // Copies of a database that exist only while something is done with it
  if (!service || /^db-(next|before|moment)$/.test(service)) return null
  // The default project's database after it moved to a newer Postgres (see postgres.mjs)
  return { project: stack ? stack[1] : 'default', service: service.replace(/^db-\d+$/, 'db') }
}
