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

// --- Statement-aware reader for the database service ------------------------
// A line-by-line pattern cannot follow a secret across the shapes SQL allows: a
// literal can be dollar-quoted, escape-quoted or split over several lines, and the
// keyword that marks a statement as holding a secret can sit on a different line
// from the value. So for the database service a statement and its companion lines
// (STATEMENT/DETAIL/CONTEXT/HINT/QUERY) are gathered, read as a whole, and — when
// anything in them concerns a secret — every literal in the whole group is taken
// out. When the text cannot be read to the end (a literal or comment left open by
// a cut line), everything from there on is taken out. Other statements are left as
// they are, so the logs keep their use.

// Names that mark a statement as holding a secret. The bare word "key" is not one
// of them (it is PRIMARY KEY, a FK detail "Key (id)=", an index name "..._key");
// only a qualified key name like api_key or encryption_key counts.
const SQL_SECRET_NAME =
  /pass|passwd|pwd|secret|crypt|vault|token|credential|(?:api|apikey|encryption|signing|private|access|session|auth|anon|service[_-]?role)[_-]?key/i
// Single keywords that introduce a connection string or similar.
const SQL_SECRET_WORD = /^(?:connection|conninfo|subscription)$/i

/**
 * Splits SQL into tokens, left to right, each consumed once (linear; the scans
 * below use sticky patterns or index lookups, so no input makes them backtrack).
 * Only the tokens that can hide or be a secret are named: string and
 * dollar-quoted literals, comments, quoted and bare identifiers. Everything else
 * (whitespace, numbers, operators, `$1` parameters) is skipped a character at a
 * time. `openFrom` is set when a literal or comment is not closed before the end.
 * @param {string} text
 */
export function tokenizeSql(text) {
  const tokens = []
  let openFrom = null
  const n = text.length
  let i = 0
  const identRe = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*/y
  const stringRe = /(?:[EeNnBbXx]|[Uu]&)?'/y
  const dollarRe = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y
  while (i < n) {
    const c = text[i]
    // Line comment -- to end of line
    if (c === '-' && text[i + 1] === '-') {
      let j = i + 2
      while (j < n && text[j] !== '\n') j++
      tokens.push({ type: 'comment', start: i, end: j })
      i = j
      continue
    }
    // Block comment /* ... */, which may nest
    if (c === '/' && text[i + 1] === '*') {
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (text[j] === '/' && text[j + 1] === '*') {
          depth++
          j += 2
        } else if (text[j] === '*' && text[j + 1] === '/') {
          depth--
          j += 2
        } else j++
      }
      if (depth > 0) {
        openFrom = i
        tokens.push({ type: 'comment', start: i, end: n })
        i = n
        break
      }
      tokens.push({ type: 'comment', start: i, end: j })
      i = j
      continue
    }
    // Dollar-quoted literal $tag$ ... $tag$ (tag may be empty; `$1` is not one)
    dollarRe.lastIndex = i
    const dollar = dollarRe.exec(text)
    if (dollar && dollar.index === i) {
      const tag = dollar[0]
      const close = text.indexOf(tag, i + tag.length)
      if (close < 0) {
        openFrom = i
        tokens.push({ type: 'literal', start: i, end: n })
        i = n
        break
      }
      tokens.push({ type: 'literal', start: i, end: close + tag.length })
      i = close + tag.length
      continue
    }
    // String literal, with an optional E/N/B/X/U& prefix
    stringRe.lastIndex = i
    const str = stringRe.exec(text)
    if (str && str.index === i) {
      const prefix = str[0]
      const escapes = /[Ee]/.test(prefix)
      let j = i + prefix.length
      let closed = false
      while (j < n) {
        const ch = text[j]
        if (ch === '\\' && escapes) {
          j += 2
          continue
        }
        if (ch === "'") {
          if (text[j + 1] === "'") {
            j += 2
            continue
          }
          j++
          closed = true
          break
        }
        j++
      }
      if (!closed) {
        openFrom = i
        tokens.push({ type: 'literal', start: i, end: n })
        i = n
        break
      }
      tokens.push({ type: 'literal', start: i, end: j })
      i = j
      continue
    }
    // Quoted identifier "..." — a name, never a secret value, but scanned so a
    // quote inside it is not mistaken for a string
    if (c === '"') {
      let j = i + 1
      let closed = false
      while (j < n) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            j += 2
            continue
          }
          j++
          closed = true
          break
        }
        j++
      }
      if (!closed) {
        openFrom = i
        tokens.push({ type: 'name', start: i, end: n, quoted: true })
        i = n
        break
      }
      tokens.push({ type: 'name', start: i, end: j, quoted: true })
      i = j
      continue
    }
    // Bare identifier
    identRe.lastIndex = i
    const ident = identRe.exec(text)
    if (ident && ident.index === i) {
      tokens.push({ type: 'name', start: i, end: i + ident[0].length, value: ident[0] })
      i += ident[0].length
      continue
    }
    i++
  }
  return { tokens, openFrom }
}

// A key=value or key: pair for a secret, as a connection string or a set_config
// name holds it, found inside a literal whose own keyword the reader can't see.
// A secret hidden inside a string literal: a key=value or key: pair (connection
// strings, set_config names), a dotted GUC name ending in a secret word, or a
// header name that stands on its own.
const SQL_SECRET_IN_LITERAL =
  /(?:password|passwd|pwd|secret|api[_-]?key|service[_-]?role[_-]?key|anon[_-]?key|access[_-]?token|refresh[_-]?token|jwt[_-]?secret)\b\s*[:=]|[a-z0-9_.]*(?:_secret|_key|password|jwt_secret)\b\s*(?:'|$)|\b(?:authorization|bearer|apikey)\b/i

// The text inside a "quoted identifier", unescaped, so a column or setting named
// in quotes ("password", "client_secret") is read like a bare name.
const quotedNameText = (text) => text.replace(/^"|"$/g, '').replace(/""/g, '"')

/**
 * Whether one SQL fragment concerns a secret, so its values must go. Bare names,
 * quoted names and the text inside a literal are all read, because an ORM quotes
 * every name and a connection string or set_config hides the name in a literal.
 * @param {ReturnType<typeof tokenizeSql>['tokens']} tokens
 * @param {string} text
 */
export function sqlConcernsSecret(tokens, text) {
  let server = false
  let options = false
  let user = false
  let mapping = false
  for (const token of tokens) {
    if (token.type === 'literal') {
      if (SQL_SECRET_IN_LITERAL.test(text.slice(token.start, token.end))) return true
      continue
    }
    if (token.type !== 'name') continue
    const name = token.quoted ? quotedNameText(text.slice(token.start, token.end)) : token.value
    if (!name) continue
    if (SQL_SECRET_NAME.test(name) || SQL_SECRET_WORD.test(name)) return true
    const lower = name.toLowerCase()
    if (lower === 'server') server = true
    else if (lower === 'options') options = true
    else if (lower === 'user') user = true
    else if (lower === 'mapping') mapping = true
  }
  return (server && options) || (user && mapping)
}

const countNewlines = (text) => {
  let count = 0
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++
  return count
}

/**
 * Takes every value, quoted name and comment out of one SQL fragment, whether or
 * not it concerns a secret (the caller has already decided that). Newlines inside
 * a removed span are kept, so the line count does not change and each line still
 * maps to the one the database wrote. Numbers are left as they are: these
 * statements hold their secrets in string or dollar-quoted literals, and keeping
 * numbers leaves the log's own timestamp and process id.
 * @param {string} text
 */
export function blankSql(text) {
  const { tokens, openFrom } = tokenizeSql(text)
  const blank = (body) => `'${REMOVED}'` + '\n'.repeat(countNewlines(body))
  const sensitive = (token) =>
    token.type === 'literal' || token.type === 'comment' || (token.type === 'name' && token.quoted)
  const firstSensitive = tokens.find(sensitive)

  // The reader cannot be sure where a literal ends when the fragment was cut
  // before it closed (openFrom), or when a backslash sits next to a quote, since
  // whether a backslash escapes depends on a server setting this reader can't see.
  // In either case everything from the first value on is taken out.
  const ambiguous = openFrom !== null || /\\/.test(text)
  if (ambiguous && firstSensitive) {
    const cut = openFrom !== null ? Math.min(openFrom, firstSensitive.start) : firstSensitive.start
    return text.slice(0, cut) + blank(text.slice(cut))
  }

  let out = ''
  let cursor = 0
  for (const token of tokens) {
    if (!sensitive(token)) continue
    out += text.slice(cursor, token.start)
    out += blank(text.slice(token.start, token.end))
    cursor = token.end
  }
  out += text.slice(cursor)
  return out
}

/**
 * Reads one SQL fragment and, if it concerns a secret, takes the values out.
 * Used for a single statement; a whole log group goes through redactDbGroup.
 * @param {string} text
 */
export function redactSqlStatement(text) {
  if (typeof text !== 'string' || text === '') return text
  const { tokens } = tokenizeSql(text)
  return sqlConcernsSecret(tokens, text) ? blankSql(text) : text
}

// The log prefix and the marker that names an entry.
const PG_PREFIX = /^(.*?\b(?:DEBUG\d?|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|STATEMENT|DETAIL|HINT|CONTEXT|QUERY|LOCATION): {1,2})/
// A line that starts a new entry (a severity, not indented).
const PG_PRIMARY = /\b(?:DEBUG\d?|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC): {1,2}/
// The marker word of an entry.
const PG_MARKER = /\b(DEBUG\d?|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|STATEMENT|DETAIL|HINT|CONTEXT|QUERY|LOCATION):/
// The SQL a primary entry carries begins after one of these intros, wherever it
// sits on the line (a slow-query line puts bind/parse/execute after "duration: …").
const PG_SQL_INTRO = /\b(?:statement|execute|bind|parse)\b[^:\n]*: {1,2}/i
// A query plan (auto_explain) holds the query text and filters, so all of it goes.
// The plan body is usually on the continuation lines, so the marker ends the line.
const PG_PLAN_INTRO = /\bplan:/i

/**
 * What a line's payload is, once the group is known to concern a secret:
 *  sql       a statement — take the values out, keep the structure
 *  statement the STATEMENT companion — like sql, but all of it on a syntax error,
 *            where the offending value can stand without quotes
 *  whole     a detail, hint, context or plan — all of it goes, only the word stays
 *  message   a severity message — only what is in double quotes goes
 *  prose     a line that is not an entry — left for the ordinary patterns
 * Returns the role and where the payload begins (after the prefix and marker).
 */
function classifyLine(body) {
  const prefix = PG_PREFIX.exec(body)
  if (!prefix) return { role: 'prose', start: 0 }
  const base = prefix[1].length
  const word = (PG_MARKER.exec(prefix[1])?.[1] || '').toUpperCase().replace(/^DEBUG\d$/, 'DEBUG')
  if (word === 'STATEMENT') return { role: 'statement', start: base }
  if (word === 'DETAIL' || word === 'HINT' || word === 'CONTEXT' || word === 'LOCATION')
    return { role: 'whole', start: base, marker: word }
  if (word === 'QUERY') return { role: 'sql', start: base }
  const msg = body.slice(base)
  const sql = PG_SQL_INTRO.exec(msg)
  if (sql) return { role: 'sql', start: base + sql.index + sql[0].length }
  const plan = PG_PLAN_INTRO.exec(msg)
  if (plan) return { role: 'plan', start: base + plan.index + plan[0].length }
  return { role: 'message', start: base }
}

// The columns named in a detail like `Key (api_key)=(...)`. Taken up to ")=(", so
// an expression index `Key (lower(token), org)=(...)` keeps its inner brackets.
// Only these columns, the SQL parts, a DETAIL's prepare: text and a CONTEXT's
// function name decide — a message's own prose (a constraint or user name) never
// does, so ordinary errors stay readable.
const PG_KEY_COLUMNS = /\bKey \((.+)\)=\(/i
function detailKeyColumns(text) {
  const match = PG_KEY_COLUMNS.exec(text)
  return match ? match[1].split(',').map((c) => c.trim()) : []
}
// A DETAIL that restates a prepared statement's SQL: "prepare: PREPARE … AS …".
const PG_DETAIL_PREPARE = /^\s*prepare: {1,2}/i

/**
 * Reads a whole log group (an entry with its companion and continuation lines)
 * and, when any part concerns a secret, takes the values out of every part. The
 * decision covers the whole group, so a keyword in the statement clears the bound
 * value on a later DETAIL line, and a secret name in a DETAIL (api_key) clears the
 * group. Only the statement parts are read as SQL; a message keeps its words and
 * loses only what is in double quotes; a detail, hint, context or plan is dropped
 * to its marker word; and on a syntax error the statement is dropped whole, since
 * the offending value may be unquoted there. A group that concerns no secret is
 * returned unchanged. Returns the cleaned joined text and whether it was secret.
 * @param {string} joined  the group's lines joined with newlines
 */
export function redactDbGroup(joined) {
  // Regions: each runs from a line's payload start through its indented
  // continuations, up to the next line that begins a new entry.
  const regions = []
  let cur = null
  let pos = 0
  let syntaxError = false
  for (const body of joined.split('\n')) {
    const start = pos
    const end = pos + body.length
    pos = end + 1
    if (/^[\t ]/.test(body)) {
      if (cur) cur.end = end
      continue
    }
    if (cur) regions.push(cur)
    const { role, start: off, marker } = classifyLine(body)
    cur = { role, start: start + off, end, marker }
    if (role === 'message' && /syntax error/i.test(body)) syntaxError = true
  }
  if (cur) regions.push(cur)

  // Only the SQL parts (statement, STATEMENT, QUERY, bind/parse, a plan's query
  // text) and the columns named in a `Key (…)=` detail decide. A message's prose,
  // and the prose of a detail, hint or context, never do, so an ordinary error
  // (a foreign-key or unique violation, a failed login, a missing table) keeps its
  // constraint name, its user name and its values.
  const concerns = (text) => sqlConcernsSecret(tokenizeSql(text).tokens, text)
  let secret = false
  for (const region of regions) {
    if (secret) break
    const fragment = joined.slice(region.start, region.end)
    if (region.role === 'sql' || region.role === 'statement' || region.role === 'plan') {
      if (concerns(fragment)) secret = true
    } else if (region.role === 'whole') {
      // A DETAIL's bound/failing values and a HINT's prose do not decide, but the
      // SQL a DETAIL restates after "prepare:", the columns a unique/foreign-key
      // detail names in "Key (…)=", and the function a CONTEXT names all do.
      if (region.marker === 'DETAIL' && PG_DETAIL_PREPARE.test(fragment)) {
        if (concerns(fragment.replace(PG_DETAIL_PREPARE, ''))) secret = true
      } else if (region.marker === 'CONTEXT') {
        if (concerns(fragment)) secret = true
      } else if (detailKeyColumns(fragment).some((col) => SQL_SECRET_NAME.test(col))) {
        secret = true
      }
    }
  }
  if (!secret) return { cleaned: joined, secret: false }

  const removedWhole = (text) => REMOVED + '\n'.repeat(countNewlines(text))
  let out = ''
  let cursor = 0
  for (const region of regions) {
    out += joined.slice(cursor, region.start)
    const text = joined.slice(region.start, region.end)
    if (region.role === 'sql') out += blankSql(text)
    else if (region.role === 'statement') out += syntaxError ? removedWhole(text) : blankSql(text)
    else if (region.role === 'whole' || region.role === 'plan') out += removedWhole(text)
    else if (region.role === 'message') out += text.replace(/"[^"]*"/g, `"${REMOVED}"`)
    else out += text
    cursor = region.end
  }
  out += joined.slice(cursor)
  return { cleaned: out, secret: true }
}

/**
 * Gathers a database log entry with its companion lines (STATEMENT, DETAIL,
 * CONTEXT, …) and its indented continuations, reads the group as one statement,
 * and takes out the secrets before the lines are handed on one by one. A line
 * that begins with the log prefix always starts a new entry — Postgres indents
 * every continuation line with a tab, so a prefix-looking line inside a value is
 * still indented and a non-indented prefix is never part of the value. A group is
 * closed when the next entry begins, when a line belongs to no entry, when it
 * grows past a line or byte limit, or at the end of the stream. When a group is
 * cut at the limit and it concerned a secret, the rest of that statement (up to
 * the next entry) is taken out too, so a value past the limit does not slip by.
 */
export class DbStatementAssembler {
  constructor({ maxLines = 200, maxBytes = 64 * 1024 } = {}) {
    this.group = []
    this.bytes = 0
    // After a secret statement is cut at the limit, its remaining lines (up to the
    // next entry) are taken out rather than kept as a fresh group with no keyword.
    this.suppressing = false
    this.maxLines = maxLines
    this.maxBytes = maxBytes
  }

  /**
   * @param {{line: string, time: string, stream: string}} entry
   * @returns {{line: string, time: string, stream: string}[]} lines ready to keep
   */
  push(entry) {
    const body = entry.line.replace(/[\r\n]+$/, '')
    const continuation = /^[\t ]/.test(body)
    const prefix = continuation ? null : PG_PREFIX.exec(body)
    const primary = prefix ? PG_PRIMARY.test(prefix[1]) : false

    if (this.suppressing) {
      if (primary) this.suppressing = false
      else return [{ ...entry, line: REMOVED }]
    }

    // A line that belongs to no entry: close the group and pass it through as is.
    if (!continuation && !prefix) {
      const done = this.#finalize(false)
      done.push(entry)
      return done
    }
    // A new entry begins: close the group that was open, then start this one.
    if (primary) {
      const done = this.#finalize(false)
      this.group = [entry]
      this.bytes = body.length
      return done
    }
    // A companion or an indented continuation joins the open group (or starts one).
    this.group.push(entry)
    this.bytes += body.length + 1
    if (this.group.length >= this.maxLines || this.bytes >= this.maxBytes) {
      return this.#finalize(true)
    }
    return []
  }

  /** Closes any open group at the end of the stream. */
  flush() {
    return this.#finalize(false)
  }

  #finalize(cut) {
    if (this.group.length === 0) return []
    const group = this.group
    this.group = []
    this.bytes = 0
    const joined = group.map((entry) => entry.line.replace(/[\r\n]+$/, '')).join('\n')
    const { cleaned, secret } = redactDbGroup(joined)
    if (cut && secret) this.suppressing = true
    if (cleaned === joined) return group
    const lines = cleaned.split('\n')
    return group.map((entry, index) => ({ ...entry, line: index < lines.length ? lines[index] : '' }))
  }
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
