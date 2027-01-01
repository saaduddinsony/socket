import { joinSqlFragments, literal, safeSql, type SafeSqlFragment } from '@supabase/pg-meta'

import { IS_PHP_EDITION } from '@/lib/edition'

/**
 * Replay hands a client the messages it missed on a private channel. Realtime keeps them in
 * `realtime.messages` for 72 hours, and row security on that table decides who may join a
 * channel (select) and who may store a message (insert with the extension `persistence`).
 *
 * This page writes three policies. The first two give access, and the third is the off
 * switch: a restrictive policy wins over every other one, so it also covers policies
 * somebody wrote by hand.
 */
export const REPLAY_READ_POLICY = 'Socket Replay: join and replay'
export const REPLAY_STORE_POLICY = 'Socket Replay: send and store'
export const REPLAY_OFF_POLICY = 'Socket Replay: storing is off'

/** Realtime sends at most this many messages when a client joins, 25 unless it asks for more. */
export const REPLAY_MAX_MESSAGES = 100
export const REPLAY_MAX_TTL_SECONDS = 72 * 60 * 60

/** Counting stops here, so a busy project does not read its whole table for a number. */
export const STORED_COUNT_LIMIT = 10_000
export const STORED_MESSAGES_PAGE = 50
const PAYLOAD_PREVIEW_LENGTH = 4000

export type ReplayReaders = 'users' | 'everyone'
export type ReplayScope =
  | { kind: 'all' }
  | { kind: 'prefix'; prefix: string }
  | { kind: 'own'; prefix: string }

export type ReplayAccess = {
  /** Who joins the channels and gets what they missed */
  readers: ReplayReaders
  /** Whether the same people may store messages, or only the project's own server */
  clientsStore: boolean
  scope: ReplayScope
}

export const DEFAULT_REPLAY_ACCESS: ReplayAccess = {
  readers: 'users',
  clientsStore: true,
  scope: { kind: 'prefix', prefix: 'room:' },
}

export type MessagesPolicy = {
  name: string
  permissive: boolean
  command: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'ALL'
  roles: string[]
  using: string | null
  check: string | null
}

export type ReplayFacts = {
  /** False until Realtime made its tables in this database */
  has_table: boolean
  /** False on a Realtime from before stored messages could expire */
  has_expiry: boolean
  policies: MessagesPolicy[]
}

export const REPLAY_FACTS_SQL = safeSql`
select
  to_regclass('realtime.messages') is not null as has_table,
  exists (
    select 1 from pg_attribute
    where attrelid = to_regclass('realtime.messages')
      and attname = 'expires_at'
      and not attisdropped
  ) as has_expiry,
  coalesce((
    select json_agg(json_build_object(
      'name', policyname,
      'permissive', permissive = 'PERMISSIVE',
      'command', cmd,
      'roles', roles::text[],
      'using', qual,
      'check', with_check
    ) order by policyname)
    from pg_policies
    where schemaname = 'realtime' and tablename = 'messages'
  ), '[]'::json) as policies;
`

export type ReplayState = {
  /**
   * `unsupported` Realtime is missing or too old
   * `not-set-up`  nothing on this page has been saved
   * `on`          the saved access is in force
   * `off`         nobody but the server may store messages
   */
  status: 'unsupported' | 'not-set-up' | 'on' | 'off'
  /** What the page saved, or undefined when nothing was saved or somebody changed it by hand */
  access?: ReplayAccess
  /** The page's own policies are there, and no longer say what this page can show */
  editedByHand: boolean
  /** Policies written elsewhere that also let somebody join a channel or store a message */
  otherPolicies: string[]
}

const OWN_POLICIES = new Set([REPLAY_READ_POLICY, REPLAY_STORE_POLICY, REPLAY_OFF_POLICY])

const unquote = (value: string) => value.replace(/''/g, "'")

// How Postgres prints the conditions `condition()` writes, with spacing evened out. The whole
// condition has to match: one with anything added to it is somebody's own and not ours to show.
// Postgres leaves out the schema of a function that is on the search path of whoever asks, and
// `auth` is on the one Studio's database user has.
const TEXT = String.raw`'((?:[^']|'')*)'::text`
const TOPIC = String.raw`\( ?SELECT (?:realtime\.)?topic\(\) AS topic\)`
const USER_ID = String.raw`\(\( ?SELECT (?:auth\.)?uid\(\) AS uid\)\)::text`
// The PHP edition keeps `extension` as varchar, which Postgres prints with its casts, and in one
// of two ways, by whether the policy was written once or read back and written again.
const EXTENSION = {
  read: String.raw`(?:\(extension = 'broadcast'::text\)|\(\(extension\)::text = 'broadcast'::text\))`,
  store: String.raw`(?:\(extension = ANY \(ARRAY\['broadcast'::text, 'persistence'::text\]\)\)|\(\(extension\)::text = ANY \((?:\(ARRAY\['broadcast'::character varying, 'persistence'::character varying\]\)::text\[\]|ARRAY\[\('broadcast'::character varying\)::text, \('persistence'::character varying\)::text\])\)\))`,
}

/** Reads the channels a policy covers, or undefined when this page did not write it like that. */
export function parseScope(
  expression: string | null | undefined,
  kind: keyof typeof EXTENSION
): ReplayScope | undefined {
  if (!expression) return undefined
  const text = expression.replace(/\s+/g, ' ')
  const extension = EXTENSION[kind]

  if (new RegExp(`^${extension}$`).test(text)) return { kind: 'all' }

  const prefix = text.match(
    new RegExp(`^\\(${extension} AND starts_with\\(${TOPIC}, ${TEXT}\\)\\)$`)
  )
  if (prefix) return { kind: 'prefix', prefix: unquote(prefix[1]) }

  const own = text.match(
    new RegExp(`^\\(${extension} AND \\(${TOPIC} = \\(${TEXT} \\|\\| ${USER_ID}\\)\\)\\)$`)
  )
  if (own) return { kind: 'own', prefix: unquote(own[1]) }

  return undefined
}

const sameScope = (a: ReplayScope, b: ReplayScope) =>
  a.kind === b.kind && (a.kind === 'all' || b.kind === 'all' || a.prefix === b.prefix)

function parseReaders(roles: string[]): ReplayReaders | undefined {
  const sorted = [...roles].sort().join(',')
  if (sorted === 'authenticated') return 'users'
  if (sorted === 'anon,authenticated') return 'everyone'
  return undefined
}

function readAccess(read?: MessagesPolicy, store?: MessagesPolicy): ReplayAccess | undefined {
  if (!read) return undefined
  const readers = parseReaders(read.roles)
  const scope = parseScope(read.using, 'read')
  if (!readers || !scope || read.command !== 'SELECT' || !read.permissive) return undefined

  if (store) {
    const storeScope = parseScope(store.check, 'store')
    const matches =
      store.command === 'INSERT' &&
      store.permissive &&
      parseReaders(store.roles) === readers &&
      !!storeScope &&
      sameScope(scope, storeScope)
    if (!matches) return undefined
  }
  return { readers, clientsStore: !!store, scope }
}

export function readReplayState(facts: ReplayFacts): ReplayState {
  const find = (name: string) => facts.policies.find((policy) => policy.name === name)
  const read = find(REPLAY_READ_POLICY)
  const store = find(REPLAY_STORE_POLICY)
  const off = find(REPLAY_OFF_POLICY)

  const access = readAccess(read, store)
  const otherPolicies = facts.policies
    .filter((policy) => !OWN_POLICIES.has(policy.name) && policy.permissive)
    .filter((policy) => ['SELECT', 'INSERT', 'ALL'].includes(policy.command))
    .map((policy) => policy.name)

  const status =
    !facts.has_table || !facts.has_expiry
      ? 'unsupported'
      : off
        ? 'off'
        : read || store
          ? 'on'
          : 'not-set-up'

  return {
    status,
    access,
    editedByHand: !!(read || store) && !access,
    otherPolicies,
  }
}

/** What is wrong with the start of a channel name, in words for the form. */
export function prefixProblem(prefix: string): string | undefined {
  if (!prefix.trim()) return 'Enter how the channel names start, for example room:'
  if (prefix !== prefix.trim()) return 'Leave out spaces at the start and the end'
  if (prefix.length > 100) return 'Keep it to 100 characters or fewer'
  if (prefix.includes('\\')) return 'Leave out backslashes'
  // A client library adds "realtime:" itself, and the policy sees the name without it
  if (prefix.toLowerCase().startsWith('realtime:')) return 'Leave out realtime: at the start'
  return undefined
}

function scopeSql(scope: ReplayScope): SafeSqlFragment | undefined {
  switch (scope.kind) {
    case 'all':
      return undefined
    case 'prefix':
      return safeSql`starts_with((select realtime.topic()), ${literal(scope.prefix)})`
    case 'own':
      return safeSql`(select realtime.topic()) = ${literal(scope.prefix)} || (select auth.uid())::text`
  }
}

function condition(extension: SafeSqlFragment, scope: ReplayScope) {
  const channels = scopeSql(scope)
  return channels ? safeSql`${extension} and ${channels}` : extension
}

/**
 * Writes the chosen access. The statements go to the database as one query, so they all
 * happen or none does. The off switch is a policy of its own and stays as it is.
 */
export function saveAccessSql({ readers, clientsStore, scope }: ReplayAccess): SafeSqlFragment {
  if (scope.kind !== 'all') {
    const problem = prefixProblem(scope.prefix)
    if (problem) throw new Error(problem)
  }
  // Only a signed-in user has an id for a channel of their own
  const everyone = readers === 'everyone' && scope.kind !== 'own'
  const roles = everyone ? safeSql`anon, authenticated` : safeSql`authenticated`

  return joinSqlFragments(
    [
      safeSql`drop policy if exists "Socket Replay: join and replay" on realtime.messages;`,
      safeSql`drop policy if exists "Socket Replay: send and store" on realtime.messages;`,
      safeSql`create policy "Socket Replay: join and replay" on realtime.messages
  for select to ${roles}
  using (${condition(safeSql`extension = 'broadcast'`, scope)});`,
      ...(clientsStore
        ? [
            safeSql`create policy "Socket Replay: send and store" on realtime.messages
  for insert to ${roles}
  with check (${condition(safeSql`extension in ('broadcast', 'persistence')`, scope)});`,
          ]
        : []),
    ],
    '\n'
  )
}

/**
 * Stops apps from storing messages, whatever other policies allow. Channels keep working,
 * and what is stored already can be replayed until it expires.
 */
export const TURN_OFF_SQL = safeSql`
drop policy if exists "Socket Replay: storing is off" on realtime.messages;
create policy "Socket Replay: storing is off" on realtime.messages
  as restrictive for insert to public
  with check (extension <> 'persistence');
`

export const TURN_ON_SQL = safeSql`drop policy if exists "Socket Replay: storing is off" on realtime.messages;`

export type StoredMessage = {
  id: string
  topic: string
  event: string | null
  inserted_at: string
  expires_at: string | null
  /** The start of the payload as text, or null for a binary message */
  payload: string | null
  payload_length: number
  binary_bytes: number | null
}

export type StoredMessagesPage = {
  count: number
  channels: number
  bytes: number
  messages: StoredMessage[]
}

/** The newest messages a client could still be sent, with how many there are. */
export function storedMessagesSql(
  channel = '',
  { phpEdition = IS_PHP_EDITION }: { phpEdition?: boolean } = {}
): SafeSqlFragment {
  const topic = channel.trim()
  const filter = topic ? safeSql`and starts_with(topic, ${literal(topic)})` : safeSql``
  if (phpEdition) return storedMessagesOfPhpEdition(filter)
  // The same conditions Realtime uses when it replays
  const replayable = safeSql`private and extension = 'broadcast'
      and coalesce(expires_at, 'infinity'::timestamp) > (now() at time zone 'utc')
      ${filter}`

  return safeSql`
with counted as (
  select topic from realtime.messages
  where ${replayable}
  limit ${literal(STORED_COUNT_LIMIT + 1)}
), newest as (
  select * from realtime.messages
  where ${replayable}
  order by inserted_at desc
  limit ${literal(STORED_MESSAGES_PAGE)}
)
select
  (select count(*)::int from counted) as count,
  (select count(distinct topic)::int from counted) as channels,
  (
    select coalesce(sum(pg_total_relation_size(inhrelid)), 0)::float8
    from pg_inherits where inhparent = 'realtime.messages'::regclass
  ) as bytes,
  coalesce((
    select json_agg(json_build_object(
      'id', id,
      'topic', topic,
      'event', event,
      'inserted_at', to_char(inserted_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'expires_at', to_char(expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'payload', left(payload::text, ${literal(PAYLOAD_PREVIEW_LENGTH)}),
      'payload_length', coalesce(length(payload::text), 0),
      'binary_bytes', octet_length(binary_payload)
    ) order by inserted_at desc)
    from newest
  ), '[]'::json) as messages;
`
}

/** The same from the PHP edition's table, which has no partitions and no binary messages. */
const storedMessagesOfPhpEdition = (filter: SafeSqlFragment) => safeSql`
with counted as (
  select topic, length(payload::text) as size from realtime.messages
  where private and persisted and expires_at > now() ${filter}
  limit ${literal(STORED_COUNT_LIMIT + 1)}
), newest as (
  select uuid, topic, event, inserted_at, expires_at, payload::text as payload from realtime.messages
  where private and persisted and expires_at > now() ${filter}
  order by inserted_at desc
  limit ${literal(STORED_MESSAGES_PAGE)}
)
select
  (select count(*)::int from counted) as count,
  (select count(distinct topic)::int from counted) as channels,
  (select coalesce(sum(size), 0)::float8 from counted) as bytes,
  coalesce((
    select json_agg(json_build_object(
      'id', uuid,
      'topic', topic,
      'event', event,
      'inserted_at', to_char(inserted_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'expires_at', to_char(expires_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'payload', left(payload, ${literal(PAYLOAD_PREVIEW_LENGTH)}),
      'payload_length', coalesce(length(payload), 0),
      'binary_bytes', null
    ) order by inserted_at desc)
    from newest
  ), '[]'::json) as messages;
`

export function formatPayload(message: StoredMessage): string {
  if (message.payload === null) {
    return message.binary_bytes === null ? 'No payload' : `Binary, ${message.binary_bytes} bytes`
  }
  if (message.payload_length > PAYLOAD_PREVIEW_LENGTH) {
    const rest = message.payload_length - PAYLOAD_PREVIEW_LENGTH
    return `${message.payload}\n… ${rest.toLocaleString('en')} more characters`
  }
  try {
    return JSON.stringify(JSON.parse(message.payload), null, 2)
  } catch {
    return message.payload
  }
}

export const REPLAY_WINDOWS = [
  { seconds: 5 * 60, label: '5 minutes' },
  { seconds: 60 * 60, label: '1 hour' },
  { seconds: 24 * 60 * 60, label: '1 day' },
  { seconds: REPLAY_MAX_TTL_SECONDS, label: '3 days (the longest)' },
] as const

/** Client code for the access on this page. The window is chosen by the app, not the server. */
export function replayExample(access: ReplayAccess, windowSeconds: number): string {
  const channel =
    access.scope.kind === 'own'
      ? `\`${access.scope.prefix.replace(/[`\\$]/g, '\\$&')}\${user.id}\``
      : JSON.stringify(`${access.scope.kind === 'prefix' ? access.scope.prefix : 'room:'}1`)
  const persist =
    windowSeconds >= REPLAY_MAX_TTL_SECONDS ? 'true' : `{ ttl: ${windowSeconds} } // seconds`
  const sender = access.clientsStore ? '' : ' On your server, with the service role key'

  return `// Needs @supabase/supabase-js 2.119.0 or newer
const channel = supabase.channel(${channel}, {
  config: {
    private: true,
    broadcast: {
      ack: true,
      // Up to ${REPLAY_MAX_MESSAGES} messages, the newest ones
      replay: { since: Date.now() - ${windowSeconds} * 1000, limit: ${REPLAY_MAX_MESSAGES} },
    },
  },
})

channel
  .on('broadcast', { event: 'message' }, ({ payload, meta }) => {
    console.log(meta?.replayed ? 'missed' : 'live', payload)
  })
  .subscribe()

// Send a message and store it.${sender}
await channel.send({
  type: 'broadcast',
  event: 'message',
  payload: { text: 'Hello' },
  persist: ${persist}
})`
}
