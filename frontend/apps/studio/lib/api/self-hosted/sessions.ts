// What the connections to a project's database do right now, and stopping one of them.

import { SettingsError } from './project-settings'
import { executeQuery } from './query'

export type DatabaseSession = {
  pid: number
  state: string
  query: string
  applicationName: string
  username: string
  /** How long its query runs or, when it is idle, how long ago the last one started */
  duration: string
  /** The first of the sessions it waits for */
  blockedBy: number | null
  /** Names the session and its query, so that a stop never hits what came after them */
  startedAt: string
  queryStartedAt: string | null
  /** Socket's own connections and those of the server itself are left alone */
  stoppable: boolean
}

// Not with the read-only user, which cannot see what other connections do
async function query<T>(sql: string, parameters?: unknown[]) {
  const { data, error } = await executeQuery<T>({ query: sql, parameters })
  if (error) throw error
  return data ?? []
}

const OF_CLIENTS = `a.pid <> pg_catalog.pg_backend_pid() AND a.backend_type = 'client backend'`
const EPOCH = (column: string) => `extract(epoch FROM ${column})::text`

// Socket's own connections, left alone whatever role they run under. The superuser test alone is
// not enough: PostgREST (authenticator), Realtime and the data pipelines all log in as ordinary,
// non-superuser roles, so without naming them a person could stop the platform's own plumbing.
const SOCKET_ROLES = [
  'supabase_admin',
  'supabase_auth_admin',
  'supabase_storage_admin',
  'supabase_functions_admin',
  'supabase_replication_admin',
  'supabase_read_only_user',
  'supabase_realtime_admin',
  'authenticator',
  'pgbouncer',
  'dashboard',
  'dashboards',
]
const SOCKET_OWN = `(
  coalesce(r.rolsuper, false)
  OR a.usename = ANY (ARRAY[${SOCKET_ROLES.map((role) => `'${role}'`).join(', ')}])
  OR coalesce(a.application_name, '') ~ '^(socket|realtime|PostgREST|pg_net|pg_cron|Logflare|postgres_exporter|supabase)'
)`
/** A session a person may stop: a real workload in this database, never one of Socket's own */
const STOPPABLE = `a.datname = current_database() AND NOT ${SOCKET_OWN}`

export async function getSessions() {
  const [[connections], sessions] = await Promise.all([
    query<Record<string, unknown>>(`SELECT
      count(*)::int AS total,
      current_setting('max_connections')::int AS max,
      count(*) FILTER (WHERE a.state = 'active')::int AS active,
      count(*) FILTER (WHERE a.state = 'idle')::int AS idle,
      count(*) FILTER (WHERE a.state LIKE 'idle in transaction%')::int AS "idleInTransaction",
      count(*) FILTER (WHERE cardinality(pg_catalog.pg_blocking_pids(a.pid)) > 0)::int AS blocked,
      coalesce(
        to_char(max(now() - a.query_start) FILTER (WHERE a.state = 'active'), 'HH24:MI:SS'), '-'
      ) AS "longestRunning"
    FROM pg_catalog.pg_stat_activity a
    WHERE ${OF_CLIENTS}`),
    query<DatabaseSession>(`SELECT
      a.pid,
      coalesce(a.state, 'idle') AS state,
      coalesce(a.query, '') AS query,
      coalesce(a.application_name, '') AS "applicationName",
      coalesce(a.usename, '') AS username,
      coalesce(to_char(now() - a.query_start, 'HH24:MI:SS'), '-') AS duration,
      (pg_catalog.pg_blocking_pids(a.pid))[1] AS "blockedBy",
      ${EPOCH('a.backend_start')} AS "startedAt",
      ${EPOCH('a.query_start')} AS "queryStartedAt",
      ${STOPPABLE} AS stoppable
    FROM pg_catalog.pg_stat_activity a
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.usesysid
    WHERE ${OF_CLIENTS}
    ORDER BY (a.state = 'active') DESC, a.query_start DESC NULLS LAST
    LIMIT 200`),
  ])
  return { connections: { ...connections, topBlocker: topBlocker(sessions) }, sessions }
}

/** The session that most others wait for. */
export function topBlocker(sessions: Pick<DatabaseSession, 'pid' | 'blockedBy'>[]): string {
  const waiting = new Map<number, number>()
  for (const { blockedBy } of sessions) {
    if (blockedBy) waiting.set(blockedBy, (waiting.get(blockedBy) ?? 0) + 1)
  }
  const [first] = [...waiting].sort((a, b) => b[1] - a[1])
  return first ? `PID ${first[0]}` : '-'
}

const SECONDS = /^\d{1,12}(\.\d{1,9})?$/

/**
 * Stops the query of a session, or closes the whole session, which undoes its transaction.
 */
export async function stopSession(input: Record<string, unknown>) {
  const { pid, startedAt, queryStartedAt, how } = input
  if (!Number.isInteger(pid) || (pid as number) < 1 || !SECONDS.test(String(startedAt))) {
    throw new SettingsError('Say which session to stop')
  }
  if (how !== 'query' && how !== 'session') {
    throw new SettingsError('Say whether to stop the query or to close the session')
  }
  if (how === 'query' && !SECONDS.test(String(queryStartedAt))) {
    throw new SettingsError('Say which query to stop')
  }
  const [found] = await query<{ stoppable: boolean; running: boolean; stopped: boolean }>(
    `WITH found AS (
      SELECT a.pid, ${STOPPABLE} AS stoppable,
        ($3 = 'session' OR (a.state = 'active' AND ${EPOCH('a.query_start')} = $4)) AS running
      FROM pg_catalog.pg_stat_activity a
      LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.usesysid
      WHERE ${OF_CLIENTS} AND a.pid = $1 AND ${EPOCH('a.backend_start')} = $2
    )
    SELECT stoppable, running, CASE
      WHEN NOT stoppable OR NOT running THEN false
      WHEN $3 = 'session' THEN pg_catalog.pg_terminate_backend(pid)
      ELSE pg_catalog.pg_cancel_backend(pid)
    END AS stopped FROM found`,
    [pid, String(startedAt), how, String(queryStartedAt ?? '')]
  )
  if (!found) throw new SettingsError('This session has ended already', 404)
  if (!found.stoppable) {
    throw new SettingsError(
      'This session belongs to Socket or to the database server itself, so it is left alone',
      403
    )
  }
  if (!found.running) throw new SettingsError('This query has ended already', 404)
  if (!found.stopped) throw new SettingsError('The database could not stop it. Try again.', 502)
  return { stopped: true }
}
