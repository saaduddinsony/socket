// What Project Copilot gets of log lines and database errors in a project that does not let it
// read rows. Such a text can repeat a value: the key of a duplicate, a statement with its
// texts, the filter of a request. No pattern finds every value, so this works the other way
// round. A text gets through only where its wording is one of those below, and the parts of it
// that vary only where they are names that the database itself has. Everything else is left out.

import { executeProjectSql } from '../project-role'
import { assertReadOnlyAccess } from '../read-only-access'

export const LEFT_OUT = '[left out: it may hold values of rows]'
const VALUE = '…'

/** The parts of a wording that vary */
const PARTS: Record<string, string> = {
  n: '"((?:[^"]|"")+)"', // a name in quotes
  u: '([^\\s"\',:()]+)', // a name without quotes, maybe with its schema
  t: '([a-zA-Z_][\\w. ]*?)(?:\\([\\d, ]*\\))?(?:\\[\\])*', // a type
  f: '([^\\s"\',:()]+)\\(([^()]*)\\)', // a function with the types of its arguments
}

const KIND =
  '(?:table|view|materialized view|foreign table|relation|schema|sequence|function|type|database|language|extension|index|role|column|trigger|policy|constraint|publication)'

const COMMAND =
  '(?:SELECT|INSERT|UPDATE|DELETE|MERGE|COPY|TRUNCATE TABLE|(?:CREATE|ALTER|DROP) (?:TABLE|INDEX|INDEX CONCURRENTLY|VIEW|MATERIALIZED VIEW|FUNCTION|SCHEMA|TYPE|TRIGGER|POLICY|EXTENSION|ROLE|SEQUENCE|DATABASE)|REFRESH MATERIALIZED VIEW|GRANT|REVOKE|COMMENT|VACUUM|REINDEX CONCURRENTLY|nextval\\(\\)|setval\\(\\))'

/** Wordings of Postgres. `%v` is a part that is never shown. */
const POSTGRES = [
  'duplicate key value violates unique constraint %n',
  '(?:insert or update|update or delete) on table %n violates (?:RESTRICT setting of )?foreign key constraint %n',
  'update or delete on table %n violates (?:RESTRICT setting of )?foreign key constraint %n on table %n',
  'null value in column %n of relation %n violates not-null constraint',
  'new row for relation %n violates check constraint %n',
  'check constraint %n of relation %n is violated by some row',
  'column %n of relation %n contains null values',
  'could not create unique index %n',
  'conflicting key value violates exclusion constraint %n',
  'new row violates row-level security policy(?: \\(USING expression\\))? for table %n',
  'new row violates row-level security policy %n for table %n',
  'infinite recursion detected in policy for relation %n',
  `permission denied for ${KIND} %u`,
  `permission denied to %v`,
  `must be owner of ${KIND} %u`,
  `${KIND} %n (?:does not exist|already exists)`,
  `${KIND} %n (?:for|of|on) (?:table|relation) %n (?:does not exist|already exists)`,
  'column %u does not exist',
  'column reference %n is ambiguous',
  'column %n is a generated column',
  'column %n is of type %t but expression is of type %t',
  'column %n cannot be cast automatically to type %t',
  'column %n can only be updated to DEFAULT',
  'column %n specified more than once',
  'column %n must appear in the GROUP BY clause or be used in an aggregate function',
  'cannot insert a non-DEFAULT value into column %n',
  '(?:missing|invalid reference to) FROM-clause entry for table %n',
  'default for column %n cannot be cast automatically to type %t',
  'function %f (?:does not exist|is not unique)',
  'function %n already exists with same argument types',
  'operator does not exist: %t (?:=|<>|<|>|<=|>=|\\+|-|\\*|/|\\|\\||~~|~~\\*|->|->>|@>|<@|&&) %t',
  'could not determine data type of parameter %v',
  'invalid input syntax for type %t',
  'invalid input syntax for type %t: %v',
  'invalid input value for enum %u: %v',
  'value too long for type %t',
  'value %v is out of range for type %t',
  '%t out of range',
  'numeric field overflow',
  'date/time field value out of range: %v',
  'malformed array literal: %v',
  'invalid byte sequence for encoding %v',
  'division by zero',
  'cannot cast type %t to %t',
  'syntax error at or near %n',
  'syntax error at end of input',
  'unterminated quoted (?:string|identifier) at or near %v',
  'more than one row returned by a subquery used as an expression',
  'query (?:returned no rows|returned more than one row|has no destination for result data)',
  'subquery must return only one column',
  'INSERT has more (?:expressions than target columns|target columns than expressions)',
  'there is no unique constraint matching given keys for referenced table %n',
  'there is no unique or exclusion constraint matching the ON CONFLICT specification',
  'ON CONFLICT DO UPDATE command cannot affect row a second time',
  `cannot drop ${KIND} %u because other objects depend on it`,
  'cannot change return type of existing function',
  'cannot change name of input parameter %n',
  `cannot execute ${COMMAND} in a read-only transaction`,
  `${COMMAND} cannot run inside a transaction block`,
  'current transaction is aborted, commands ignored until end of transaction block',
  'deadlock detected',
  'could not serialize access due to (?:concurrent (?:update|delete)|read/write dependencies among transactions)',
  'could not obtain lock on row in relation %n',
  'canceling statement due to (?:statement timeout|lock timeout|user request|conflict with recovery)',
  'canceling autovacuum task',
  'terminating (?:connection|background worker) due to (?:administrator command|idle-session timeout|idle-in-transaction timeout|conflict with recovery)',
  'sorry, too many clients already',
  'too many connections for (?:role|database) %n',
  'remaining connection slots are reserved for %v',
  'password authentication failed for user %n',
  'role %n is not permitted to log in',
  'no pg_hba.conf entry for %v',
  'unrecognized configuration parameter %v',
  'the database system is (?:starting up|shutting down|in recovery mode|ready to accept connections|shut down|not yet accepting connections)',
  'database system (?:is|was) (?:shut down|ready to accept connections|interrupted)%v',
  'received (?:fast|smart|immediate) shutdown request',
  '(?:unexpected EOF on client connection|connection to client lost|could not (?:receive data from|send data to) client)%v',
  'checkpoint (?:starting|complete): %v',
  'out of (?:memory|shared memory)',
  'could not (?:open|read|write|extend) file %v',
  'stack depth limit exceeded',
  'schema cache %v',
]

/** Wordings of the other services, with or without the status in front */
const SERVICES = [
  'request (?:started|completed)',
  'Invalid login credentials',
  'Email not confirmed',
  'Phone not confirmed',
  'User already registered',
  'User not found',
  'User is banned',
  'User from sub claim in JWT does not exist',
  'Signups not allowed for (?:this instance|otp)',
  '(?:Email|SMS|Request) rate limit (?:exceeded|reached)',
  'For security purposes, you can only request this after %v',
  '(?:Token has expired or is invalid|Email link is invalid or has expired)',
  'Invalid Refresh Token: (?:Refresh Token Not Found|Already Used|Session Expired|Session Expired \\(Inactivity\\)|Session Expired \\(Revoked by Newer Login\\))',
  '(?:This endpoint requires a Bearer token|missing authorization header|Auth session missing!?)',
  'invalid (?:claim: missing sub claim|JWT)',
  'invalid (?:claim|JWT): %v',
  '(?:bad_jwt|jwt expired|jwt malformed|jwt must be provided|invalid signature|JWT expired|JWSError JWSInvalidSignature)',
  'Error sending (?:confirmation|recovery|magic link|invite|email change) email',
  'Error sending (?:confirmation|magic link|invite) (?:email|sms|mail)',
  'Unable to validate email address: invalid format',
  'Password should (?:be at least|contain at least) %v',
  'Unsupported provider: (?:provider is not enabled|missing OAuth secret)',
  'Database error (?:saving new user|querying schema|finding user|loading user|creating new user|deleting user|updating user)',
  '(?:Object|Bucket) not found',
  'The resource already exists',
  'The object exceeded the maximum allowed size',
  'mime type %v is not supported',
  'Invalid (?:key|JWT|Compact JWS)',
  'Invalid key: %v',
  'Unauthorized',
  'Access denied',
  '(?:Listening on|Starting PostgREST|Successfully connected to|Schema cache (?:queried|loaded)|Config reloaded|Attempting to (?:connect|reconnect))%v',
  'Failed to load the schema cache%v',
]

type Wording = { pattern: RegExp; kinds: string[] }

function wording(text: string): Wording {
  const kinds: string[] = []
  const pattern = text
    .split(/(%[nutfv])/)
    .map((piece) => {
      const kind = /^%([nutfv])$/.exec(piece)?.[1]
      if (kind === 'v') {
        kinds.push('v')
        return '([\\s\\S]*)'
      }
      if (kind) {
        kinds.push(...(kind === 'f' ? ['f', 'a'] : [kind]))
        return PARTS[kind]
      }
      kinds.push('fixed')
      return `(${piece})`
    })
    .join('')
  return { pattern: new RegExp(`^${pattern}$`), kinds }
}
const DATABASE_WORDINGS = POSTGRES.map(wording)
const SERVICE_WORDINGS = SERVICES.map(wording)

/** Names of types that Postgres writes and keeps under another name */
const TYPE_NAMES = new Set(
  `bigint,smallint,integer,boolean,real,double precision,character,character varying,decimal,
   numeric,timestamp,timestamp without time zone,timestamp with time zone,time without time zone,
   time with time zone,interval,bit varying,unknown,record`
    .split(',')
    .map((name) => name.trim())
)

/** What the codes of Postgres stand for. A text of somebody's own can carry any other code. */
const CODES: Record<string, string> = {
  '22001': 'value too long',
  '22003': 'number out of range',
  '22007': 'invalid date or time',
  '22P02': 'text that does not fit the type',
  '22012': 'division by zero',
  '23502': 'not-null violation',
  '23503': 'foreign key violation',
  '23505': 'unique violation',
  '23514': 'check violation',
  '23P01': 'exclusion violation',
  '25006': 'read-only transaction',
  '2BP01': 'other objects depend on it',
  '40001': 'serialization failure',
  '40P01': 'deadlock',
  '42501': 'not allowed',
  '42601': 'syntax error',
  '42701': 'duplicate column',
  '42702': 'ambiguous column',
  '42703': 'unknown column',
  '42704': 'unknown object',
  '42710': 'duplicate object',
  '42723': 'duplicate function',
  '42803': 'grouping error',
  '42804': 'wrong type',
  '42830': 'invalid foreign key',
  '42846': 'types that cannot be cast',
  '42883': 'unknown function or operator',
  '42P01': 'unknown table',
  '42P07': 'duplicate table',
  '42P10': 'invalid column reference',
  '42P17': 'invalid definition of an object',
  '53300': 'too many connections',
  '55P03': 'lock not available',
  '57014': 'canceled, for example because it took too long',
  P0001: 'an error raised by a function',
}

const METHODS = 'GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS'
const REQUEST = new RegExp(`^(${METHODS}) (/\\S*|\\S+://\\S+)(?: (\\d{3}))?$`)

/** Parts of an address that are the same in every project */
const ROUTES = new Set(
  `projects rest auth storage realtime functions graphql graphql-admin v1 rpc object public sign
   authenticated info list list-v2 copy move upload resumable render image bucket s3 tus
   websocket api broadcast health status token signup signin login logout user users admin
   verify otp magiclink recover reauthenticate resend settings authorize callback factors
   challenge invite generate_link sso saml acs metadata audit identities passkeys oauth
   .well-known jwks.json openid-configuration agents knowledge-bases workflows sources runs`.split(
    /\s+/
  )
)
/** What a filter of the Data API and of Auth is called, beside the names of columns */
const PARAMETERS = new Set(
  `select order limit offset on_conflict columns and or not grant_type redirect_to type page
   per_page download width height quality resize format`.split(/\s+/)
)

const POSTGRES_LINE = /(?:^|\s)(LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC): {1,2}([\s\S]*)$/
const CODE = /^([0-9A-Z]{5}): /

/** One text, taken apart: what may be shown as it is, and what only if it is a known name */
type Piece = string | { name: string } | { type: string }

function piecesOf(text: string, wordings: Wording[]): Piece[] | null {
  for (const { pattern, kinds } of wordings) {
    const found = pattern.exec(text)
    if (!found) continue
    return kinds.flatMap((kind, index): Piece[] => {
      const part = found[index + 1] ?? ''
      switch (kind) {
        case 'fixed':
          return [part]
        case 'n':
          return ['"', { name: part.replaceAll('""', '"') }, '"']
        case 'u':
          return [{ name: part }]
        case 't':
          return [{ type: part }]
        case 'f':
          return [{ name: part }, '(']
        case 'a': {
          const types = part.split(',').map((type) => type.trim())
          const shown = types.flatMap((type, at): Piece[] => [
            ...(at > 0 ? [', '] : []),
            ...(type ? [{ type: type.replace(/(\[\])+$/, '') }] : []),
          ])
          return [...shown, ')']
        }
        default:
          return part ? [VALUE] : []
      }
    })
  }
  return null
}

function requestPieces(text: string): Piece[] | null {
  const found = REQUEST.exec(text)
  if (!found) return null
  const [, method, address, status] = found
  const [path, query] = address.replace(/^\w+:\/\/[^/]*/, '').split('?', 2)
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  }
  const pieces: Piece[] = [`${method} `]
  for (const part of path.split('/').slice(1)) {
    pieces.push('/')
    if (part) pieces.push(ROUTES.has(part) ? part : { name: decode(part) })
  }
  if (query) {
    query
      .split('&')
      .slice(0, 20)
      .forEach((pair, index) => {
        const name = decode(pair.split('=')[0])
        pieces.push(index ? '&' : '?', PARAMETERS.has(name) ? name : { name }, `=${VALUE}`)
      })
  }
  if (status) pieces.push(` ${status}`)
  return pieces
}

function databasePieces(text: string): Piece[] {
  // Details, hints, the statement and the function it came from follow on lines of their own
  const [first] = text.split('\n')
  const code = CODE.exec(first)?.[1]
  const about = code && Object.hasOwn(CODES, code) ? `${code} (${CODES[code]}): ` : ''
  const message = piecesOf(code ? first.slice(7) : first, DATABASE_WORDINGS)
  return [about, ...(message ?? [LEFT_OUT])]
}

/** What may be said of one log line. Null when nothing of it is known. */
function linePieces(message: string): Piece[] | null {
  const postgres = POSTGRES_LINE.exec(message)
  if (postgres) {
    const pieces = databasePieces(postgres[2])
    return pieces.at(-1) === LEFT_OUT ? null : [`${postgres[1]}: `, ...pieces]
  }
  // Socket's log service joins the message, the request and the error of a line like this
  const known = message.split(' | ').flatMap((part) => {
    const text = part.trim()
    const status = /^\d{3}: /.exec(text)?.[0] ?? ''
    const pieces =
      requestPieces(text) ??
      piecesOf(text.slice(status.length), SERVICE_WORDINGS) ??
      piecesOf(text.slice(status.length).replace(/^ERROR: /, ''), DATABASE_WORDINGS)
    return pieces ? [[status, ...pieces]] : []
  })
  return known.length === 0
    ? null
    : known.flatMap((pieces, index) => (index ? [' | ', ...pieces] : pieces))
}

const KNOWN_NAMES = `
  SELECT w.name FROM (SELECT DISTINCT jsonb_array_elements_text($1::jsonb) AS name) w WHERE
       w.name IN (SELECT relname::text FROM pg_class) OR w.name IN (SELECT attname::text FROM pg_attribute WHERE NOT attisdropped)
    OR w.name IN (SELECT nspname::text FROM pg_namespace) OR w.name IN (SELECT proname::text FROM pg_proc)
    OR w.name IN (SELECT conname::text FROM pg_constraint) OR w.name IN (SELECT typname::text FROM pg_type)
    OR w.name IN (SELECT tgname::text FROM pg_trigger) OR w.name IN (SELECT polname::text FROM pg_policy)
    OR w.name IN (SELECT rolname::text FROM pg_roles) OR w.name IN (SELECT extname::text FROM pg_extension)
    OR w.name IN (SELECT datname::text FROM pg_database) OR w.name IN (SELECT word::text FROM pg_get_keywords())`
const KNOWN_BUCKETS = `
  SELECT id AS name FROM storage.buckets WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`

const MAX_NAMES = 1000

/** Which of these are names of something in the database. None when it does not answer. */
async function knownNames(names: string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set()
  const parameters = [JSON.stringify(names.slice(0, MAX_NAMES))]
  try {
    await assertReadOnlyAccess()
    const answers = await Promise.all(
      [KNOWN_NAMES, KNOWN_BUCKETS].map((query) =>
        executeProjectSql<{ name: string }>({ query, parameters, readOnly: true })
      )
    )
    return new Set(answers.flatMap(({ data }) => (data ?? []).map(({ name }) => name)))
  } catch {
    return new Set()
  }
}

/** `shop.orders` and `"Order lines"` are known when each part of them is */
const partsOf = (name: string) => name.split('.')

async function show(texts: (Piece[] | null)[], alsoKnown = ''): Promise<(string | null)[]> {
  const wanted = new Set<string>()
  for (const piece of texts.flatMap((pieces) => pieces ?? [])) {
    if (typeof piece === 'string') continue
    for (const part of partsOf('name' in piece ? piece.name : piece.type)) wanted.add(part)
  }
  const known = await knownNames([...wanted].filter(Boolean))
  const words = new Set(alsoKnown.match(/[\p{L}_][\p{L}\p{N}_$]*/gu) ?? [])
  const isKnown = (part: string) => known.has(part) || words.has(part)
  return texts.map(
    (pieces) =>
      pieces
        ?.map((piece) => {
          if (typeof piece === 'string') return piece
          if ('type' in piece && TYPE_NAMES.has(piece.type)) return piece.type
          const name = 'name' in piece ? piece.name : piece.type
          return partsOf(name).every(isKnown) ? name : VALUE
        })
        .join('') ?? null
  )
}

/** Messages of log lines, in the same order. Null for one that is left out. */
export const logMessagesWithoutValues = (messages: string[]) => show(messages.map(linePieces))

/**
 * An error of the database. With `sql`, the statement that Copilot itself wrote, its words are
 * known too, so that it learns which name it got wrong.
 */
export async function errorWithoutValues(error: string, sql?: string): Promise<string> {
  const [text] = await show([databasePieces(error.replace(/^\s*(ERROR|FATAL): {1,2}/, ''))], sql)
  return text ?? LEFT_OUT
}
