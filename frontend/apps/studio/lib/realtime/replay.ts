// Replay: clients that join a private channel late, or reconnect, get the messages
// they missed.
//
// The Realtime service does the work. It stores a broadcast message as a row in the
// project's own `realtime.messages` table (always for messages sent from the database,
// and for messages sent by an app when the sender asks for it with `persist`), drops
// rows after 72 hours, and returns up to 100 of them to a client that joins with the
// `replay` option. Who may store and replay is decided by row-level security policies
// on that table.
//
// Everything on the Replay page is read from, and written to, the project's database:
// this file builds that SQL and reads its answers. Nothing here talks to Realtime, so
// the page works the same for the default project and for a project with its own stack.

import {
  ident,
  joinSqlFragments,
  literal,
  safeSql,
  type SafeSqlFragment,
} from '@supabase/pg-meta/src/pg-format'

/** Realtime drops a stored message after this long. It is not a setting of the service. */
export const REPLAY_KEEP_SECONDS = 72 * 60 * 60
/** What a client gets on join when it sets no `limit`, and the most it can ask for. */
export const REPLAY_DEFAULT_LIMIT = 25
export const REPLAY_MAX_LIMIT = 100

/** The policy that stops apps from storing messages while it exists. */
export const STORING_OFF_POLICY = 'socket_replay_storing_off'
/** The trigger and function that shorten how long a message can be replayed. */
export const WINDOW_TRIGGER = 'socket_replay_window'

/** The replay windows offered on the page, in seconds. The last one is Realtime's own. */
export const REPLAY_WINDOWS = [
  { seconds: 5 * 60, label: '5 minutes' },
  { seconds: 60 * 60, label: '1 hour' },
  { seconds: 6 * 60 * 60, label: '6 hours' },
  { seconds: 24 * 60 * 60, label: '24 hours' },
  { seconds: REPLAY_KEEP_SECONDS, label: '72 hours' },
] as const

const UTC_NOW = safeSql`timezone('utc', clock_timestamp())`
const REPLAYABLE_ROW = safeSql`extension = 'broadcast' and private`
const NOT_EXPIRED = safeSql`coalesce(expires_at, 'infinity'::timestamp) > ${UTC_NOW}`
const iso = (column: SafeSqlFragment) =>
  safeSql`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export type ReplayState = {
  /** `realtime.messages` exists in this database */
  hasTable: boolean
  /** Realtime has set the table up for stored messages (it has `expires_at`) */
  ready: boolean
  /** apps may not store messages: the page's switch is off */
  storingOff: boolean
  /** seconds a message stays replayable, or null for Realtime's own 72 hours */
  windowSeconds: number | null
}

/** Reads only the catalog, so it works on a database Realtime never touched. */
export function replayStateSql(): SafeSqlFragment {
  return safeSql`
select
  to_regclass('realtime.messages') is not null as has_table,
  exists (
    select 1 from pg_attribute
    where attrelid = to_regclass('realtime.messages') and attname = 'expires_at' and not attisdropped
  ) as ready,
  exists (
    select 1 from pg_policy
    where polrelid = to_regclass('realtime.messages') and polname = ${literal(STORING_OFF_POLICY)}
  ) as storing_off,
  (
    select pg_get_triggerdef(oid) from pg_trigger
    where tgrelid = to_regclass('realtime.messages') and tgname = ${literal(WINDOW_TRIGGER)}
      and tgenabled <> 'D'
    limit 1
  ) as window_trigger
`
}

/** The seconds in the trigger's definition, e.g. `... socket_replay_window('3600')`. */
export function windowSecondsFromTrigger(definition: unknown): number | null {
  if (typeof definition !== 'string') return null
  const match = definition.match(/socket_replay_window\('(\d+)'\)\s*$/)
  if (!match) return null
  const seconds = Number(match[1])
  if (!Number.isInteger(seconds) || seconds < 1 || seconds >= REPLAY_KEEP_SECONDS) return null
  return seconds
}

export function parseReplayState(rows: unknown): ReplayState {
  const row = (Array.isArray(rows) ? rows[0] : undefined) ?? {}
  return {
    hasTable: row.has_table === true,
    ready: row.ready === true,
    storingOff: row.storing_off === true,
    windowSeconds: windowSecondsFromTrigger(row.window_trigger),
  }
}

// ---------------------------------------------------------------------------
// What is stored
// ---------------------------------------------------------------------------

export type ReplayTotals = {
  stored: number
  replayable: number
  topics: number
  oldest: string | null
  bytes: number
}

export function replayTotalsSql(): SafeSqlFragment {
  return safeSql`
select
  count(*) filter (where ${REPLAYABLE_ROW}) as stored,
  count(*) filter (where ${REPLAYABLE_ROW} and ${NOT_EXPIRED}) as replayable,
  count(distinct topic) filter (where ${REPLAYABLE_ROW}) as topics,
  ${iso(safeSql`min(inserted_at) filter (where ${REPLAYABLE_ROW})`)} as oldest,
  (
    select coalesce(sum(pg_total_relation_size(inhrelid)), 0)
    from pg_inherits where inhparent = 'realtime.messages'::regclass
  ) as bytes
from realtime.messages
`
}

export function parseReplayTotals(rows: unknown): ReplayTotals {
  const row = (Array.isArray(rows) ? rows[0] : undefined) ?? {}
  return {
    stored: Number(row.stored ?? 0),
    replayable: Number(row.replayable ?? 0),
    topics: Number(row.topics ?? 0),
    oldest: typeof row.oldest === 'string' ? row.oldest : null,
    bytes: Number(row.bytes ?? 0),
  }
}

export type ReplayTopic = {
  topic: string
  stored: number
  replayable: number
  latest: string | null
}

export function replayTopicsSql(limit = 50): SafeSqlFragment {
  return safeSql`
select
  topic,
  count(*) as stored,
  count(*) filter (where ${NOT_EXPIRED}) as replayable,
  ${iso(safeSql`max(inserted_at)`)} as latest
from realtime.messages
where ${REPLAYABLE_ROW}
group by topic
order by max(inserted_at) desc
limit ${literal(limit)}
`
}

export function parseReplayTopics(rows: unknown): ReplayTopic[] {
  if (!Array.isArray(rows)) return []
  return rows.map((row) => ({
    topic: String(row.topic),
    stored: Number(row.stored ?? 0),
    replayable: Number(row.replayable ?? 0),
    latest: typeof row.latest === 'string' ? row.latest : null,
  }))
}

export type ReplayMessage = {
  id: string
  /** the row's own timestamp text, needed to find the row again */
  insertedAtRaw: string
  insertedAt: string
  event: string | null
  payload: unknown
  /** size of a message that was sent as bytes, not JSON */
  binaryBytes: number | null
  expiresAt: string | null
  replayable: boolean
}

export function replayMessagesSql(topic: string, limit = REPLAY_MAX_LIMIT): SafeSqlFragment {
  return safeSql`
select
  id,
  inserted_at::text as inserted_at_raw,
  ${iso(safeSql`inserted_at`)} as inserted_at,
  event,
  payload,
  octet_length(binary_payload) as binary_bytes,
  ${iso(safeSql`expires_at`)} as expires_at,
  ${NOT_EXPIRED} as replayable
from realtime.messages
where ${REPLAYABLE_ROW} and topic = ${literal(topic)}
order by inserted_at desc
limit ${literal(limit)}
`
}

export function parseReplayMessages(rows: unknown): ReplayMessage[] {
  if (!Array.isArray(rows)) return []
  return rows.map((row) => ({
    id: String(row.id),
    insertedAtRaw: String(row.inserted_at_raw),
    insertedAt: String(row.inserted_at),
    event: typeof row.event === 'string' ? row.event : null,
    payload: row.payload ?? null,
    binaryBytes:
      row.binary_bytes === null || row.binary_bytes === undefined ? null : Number(row.binary_bytes),
    expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
    replayable: row.replayable === true,
  }))
}

/** Removes one stored message, so clients that join later no longer get it. */
export function deleteMessageSql(
  message: Pick<ReplayMessage, 'id' | 'insertedAtRaw'>
): SafeSqlFragment {
  return safeSql`
delete from realtime.messages
where id = ${literal(message.id)}::uuid and inserted_at = ${literal(message.insertedAtRaw)}::timestamp
`
}

/** Removes every stored message of a topic. */
export function clearTopicSql(topic: string): SafeSqlFragment {
  return safeSql`
delete from realtime.messages
where ${REPLAYABLE_ROW} and topic = ${literal(topic)}
`
}

/**
 * Sends a message from the database to everyone on a private channel. Realtime
 * delivers it and keeps it for replay.
 */
export function sendStoredMessageSql(
  topic: string,
  event: string,
  payload: unknown
): SafeSqlFragment {
  return safeSql`select realtime.send(${literal(JSON.stringify(payload))}::jsonb, ${literal(event)}, ${literal(topic)}, true)`
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Lets apps store messages, or stops them. Off is a restrictive policy: whatever the
 * other policies allow, no client or REST call can store a message. Messages are still
 * delivered, and messages sent from the database are still stored.
 */
export function setStoringSql(on: boolean): SafeSqlFragment {
  const drop = safeSql`drop policy if exists ${ident(STORING_OFF_POLICY)} on realtime.messages;`
  if (on) return drop
  return safeSql`
${drop}
create policy ${ident(STORING_OFF_POLICY)} on realtime.messages
  as restrictive for insert to public
  with check (realtime.messages.extension <> 'persistence');
`
}

/**
 * Sets how long a stored message can be replayed. Realtime keeps a message for 72
 * hours and has no shorter setting of its own, so a shorter window is a trigger that
 * gives every stored message an earlier end. It also covers messages sent from the
 * database, which otherwise have no end before Realtime drops them. A shorter window
 * applies to the messages already stored too. `null`, or 72 hours, removes the trigger.
 */
export function setWindowSql(seconds: number | null): SafeSqlFragment {
  const drop = safeSql`drop trigger if exists ${ident(WINDOW_TRIGGER)} on realtime.messages;`
  if (seconds === null || seconds >= REPLAY_KEEP_SECONDS) {
    return safeSql`
${drop}
drop function if exists realtime.${ident(WINDOW_TRIGGER)}();
`
  }
  if (!Number.isInteger(seconds) || seconds < 1) {
    throw new Error('The replay window must be a whole number of seconds')
  }
  const text = literal(String(seconds))
  return safeSql`
create or replace function realtime.${ident(WINDOW_TRIGGER)}() returns trigger
language plpgsql as $socket_replay$
begin
  if new.extension = 'broadcast' and new.private then
    new.expires_at := least(
      coalesce(new.expires_at, 'infinity'::timestamp),
      timezone('utc', clock_timestamp()) + make_interval(secs => tg_argv[0]::int)
    );
  end if;
  return new;
end
$socket_replay$;
${drop}
create trigger ${ident(WINDOW_TRIGGER)} before insert on realtime.messages
  for each row execute function realtime.${ident(WINDOW_TRIGGER)}(${text});
update realtime.messages
set expires_at = inserted_at + make_interval(secs => ${text}::int)
where ${REPLAYABLE_ROW}
  and coalesce(expires_at, 'infinity'::timestamp) > inserted_at + make_interval(secs => ${text}::int);
`
}

// ---------------------------------------------------------------------------
// Who may store and replay
// ---------------------------------------------------------------------------

export type ReplayPolicy = {
  name: string
  command: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'ALL'
  roles: string[]
  permissive: boolean
  using: string | null
  check: string | null
}

export function replayPoliciesSql(): SafeSqlFragment {
  return safeSql`
select policyname as name, cmd as command, roles::text[] as roles,
  permissive = 'PERMISSIVE' as permissive, qual as using, with_check as check
from pg_policies
where schemaname = 'realtime' and tablename = 'messages'
order by policyname
`
}

export function parseReplayPolicies(rows: unknown): ReplayPolicy[] {
  if (!Array.isArray(rows)) return []
  return rows.map((row) => ({
    name: String(row.name),
    command: String(row.command).toUpperCase() as ReplayPolicy['command'],
    roles: Array.isArray(row.roles)
      ? row.roles.map(String)
      : String(row.roles ?? '')
          .replace(/^\{|\}$/g, '')
          .split(',')
          .filter(Boolean),
    permissive: row.permissive === true,
    using: typeof row.using === 'string' ? row.using : null,
    check: typeof row.check === 'string' ? row.check : null,
  }))
}

export type PolicyAbilities = {
  replay: boolean
  send: boolean
  store: boolean
}

/**
 * What a policy lets its roles do, as far as its text shows. Joining a private channel
 * and replaying need `select`. Sending needs `insert`, and Realtime tells sending and
 * storing apart by the row's `extension`: a policy that never looks at it allows both,
 * one that names `persistence` allows storing.
 */
export function policyAbilities(policy: ReplayPolicy): PolicyAbilities {
  if (!policy.permissive) return { replay: false, send: false, store: false }
  const reads = policy.command === 'SELECT' || policy.command === 'ALL'
  const writes = policy.command === 'INSERT' || policy.command === 'ALL'
  const check = (policy.check ?? policy.using ?? '').toLowerCase()
  const looksAtExtension = /\bextension\b/.test(check)
  return {
    replay: reads,
    send: writes && (!looksAtExtension || check.includes("'broadcast'")),
    store: writes && (!looksAtExtension || check.includes("'persistence'")),
  }
}

export type AccessRule = {
  /** which channels: every one, one by its exact name, or all whose name starts with the text */
  match: 'any' | 'exact' | 'prefix'
  topic: string
  role: 'authenticated' | 'anon'
  replay: boolean
  send: boolean
  store: boolean
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`)

function topicCondition(rule: AccessRule): SafeSqlFragment | null {
  if (rule.match === 'any') return null
  if (rule.match === 'exact') return safeSql`(select realtime.topic()) = ${literal(rule.topic)}`
  return safeSql`(select realtime.topic()) like ${literal(`${escapeLike(rule.topic)}%`)}`
}

export function accessRuleNames(rule: AccessRule): {
  read: string
  write: string
} {
  const where =
    rule.match === 'any' ? 'all channels' : rule.match === 'exact' ? rule.topic : `${rule.topic}*`
  const who = rule.role === 'anon' ? 'anyone' : 'signed-in users'
  const base = `Replay: ${who} on ${where}`.slice(0, 50)
  return { read: `${base} (read)`, write: `${base} (write)` }
}

export function validateAccessRule(rule: AccessRule): string | null {
  if (rule.match !== 'any' && rule.topic.trim() === '') return 'Enter a channel name'
  if (rule.topic.length > 200) return 'The channel name is too long'
  if (!rule.replay && !rule.send && !rule.store) return 'Choose at least one thing to allow'
  if (rule.store && !rule.send) return 'Storing a message needs sending it'
  return null
}

/** The policies of an access rule. A rule is one policy for reading and one for writing. */
export function createAccessRuleSql(rule: AccessRule): SafeSqlFragment {
  const problem = validateAccessRule(rule)
  if (problem) throw new Error(problem)
  const names = accessRuleNames(rule)
  const role = ident(rule.role)
  const topic = topicCondition(rule)
  const statements: SafeSqlFragment[] = []
  if (rule.replay) {
    statements.push(safeSql`create policy ${ident(names.read)} on realtime.messages
  for select to ${role}
  using (${topic ?? safeSql`true`});`)
  }
  if (rule.send) {
    const extensions = rule.store ? safeSql`('broadcast', 'persistence')` : safeSql`('broadcast')`
    const conditions = [
      ...(topic ? [topic] : []),
      safeSql`realtime.messages.extension in ${extensions}`,
    ]
    statements.push(safeSql`create policy ${ident(names.write)} on realtime.messages
  for insert to ${role}
  with check (${joinSqlFragments(conditions, ' and ')});`)
  }
  return joinSqlFragments(statements, '\n')
}

export function dropPolicySql(name: string): SafeSqlFragment {
  return safeSql`drop policy if exists ${ident(name)} on realtime.messages;`
}

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------

export function windowLabel(seconds: number | null): string {
  const value = seconds ?? REPLAY_KEEP_SECONDS
  const known = REPLAY_WINDOWS.find((item) => item.seconds === value)
  if (known) return known.label
  if (value % 3600 === 0) return `${value / 3600} hours`
  if (value % 60 === 0) return `${value / 60} minutes`
  return `${value} seconds`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/** The code an app needs, with the project's address already filled in. */
export function replaySnippet(apiUrl: string, topic = 'room:1'): string {
  return `import { createClient } from '@supabase/supabase-js' // 2.119.0 or later

const supabase = createClient('${apiUrl}', '<your anon key>')

// Private channels only. Sign the user in first, or allow the anon key in a rule.
const channel = supabase.channel('${topic}', {
  config: {
    private: true,
    broadcast: {
      ack: true,
      // Get what was sent in the last hour, at most ${REPLAY_DEFAULT_LIMIT} messages (up to ${REPLAY_MAX_LIMIT})
      replay: { since: Date.now() - 60 * 60 * 1000, limit: ${REPLAY_DEFAULT_LIMIT} },
    },
  },
})

channel
  .on('broadcast', { event: 'message' }, (message) => {
    // message.meta.replayed is true for a message the client missed
    console.log(message.meta?.replayed ? 'missed' : 'live', message.payload)
  })
  .subscribe(async (status) => {
    if (status !== 'SUBSCRIBED') return
    // persist: true keeps the message for replay. Without it, it is delivered and gone.
    const result = await channel.send({
      type: 'broadcast',
      event: 'message',
      payload: { id: crypto.randomUUID(), text: 'Hello' },
      persist: true,
    })
    console.log(result) // 'ok', or a reason such as 'persistence_unauthorized'
  })
`
}
