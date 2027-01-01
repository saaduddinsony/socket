// SQL of a caller that may only read: an access token without the right to write, the MCP server
// as it is by default, and anyone who asks for read-only SQL.
//
// It runs as a login of its own that lives for an hour, one for each caller and project, like the
// ones the CLI gets. `supabase_read_only_user` belongs to Socket and stays out of reach.

import {
  callerMarker,
  createReader,
  LOGIN_ROLE_TTL_SECONDS,
  refreshReadGroupGrants,
  type Caller,
} from './management/login-role'
import { COLUMN_RESTRICTED_COLUMNS } from './read-scope-shared'
import { currentStack } from './project-stack'
import { executeQuery, type QueryOptions } from './query'
import { assertReadOnlyAccess } from './read-only-access'
import { PgMetaDatabaseError, type WrappedResult } from './types'

type Reader = { until: number; login: ReturnType<typeof createReader> }

// Two routes of the server can hold two copies of this file
const shared = globalThis as unknown as { __socketReaders?: Map<string, Reader> }
const readers = (shared.__socketReaders ??= new Map())

/** A statement may still take a while when it starts, so a login is replaced well before its end */
const USED_FOR_MS = (LOGIN_ROLE_TTL_SECONDS * 1000) / 2

function readerOf(caller: Caller): { key: string; reader: Reader } {
  const now = Date.now()
  for (const [key, reader] of readers) if (reader.until <= now) readers.delete(key)
  const key = `${currentStack().ref} ${callerMarker(caller)}`
  let reader = readers.get(key)
  if (!reader) {
    reader = { until: now + USED_FOR_MS, login: createReader(caller) }
    readers.set(key, reader)
  }
  return { key, reader }
}

/** The database no longer knows the login: it was restored, or the login was changed or removed */
const isUnknownLogin = (error: Error) =>
  error instanceof PgMetaDatabaseError &&
  (['28P01', '28000'].includes(error.code) ||
    /authentication failed|role .* does not exist/.test(error.message))

/**
 * A read was refused for a missing privilege: a schema or table made since the group was last
 * refreshed. Refreshing the group's grants and trying once more lets the read succeed.
 */
const isMissingPrivilege = (error: Error) =>
  error instanceof PgMetaDatabaseError && error.code === '42501'

// Postgres reports a column that is closed to read-only access as "permission denied for table
// <t>", with no hint that only some columns are shut. This line is added so the caller knows to
// name the open columns rather than use `select *`, and that some tables cannot be read at all.
const READ_ONLY_HINT =
  `This connection can only read, so some columns and tables that hold session or credential data ` +
  `are closed to it. These tables are readable except some columns — name the columns you need ` +
  `instead of "select *": ` +
  Object.entries(COLUMN_RESTRICTED_COLUMNS)
    .map(([table, cols]) => `${table} (closed: ${cols.join(', ')})`)
    .join('; ') +
  `. Some tables that hold sessions, tokens, keys or workflow settings cannot be read at all.`

// A view reads with its owner's rights, so one built over closed data is not granted to a read-only
// connection even when its base schema is open. Postgres reports this as "permission denied for view
// <v>", which does not say why; this line tells the caller the view itself exposes closed data.
const READ_ONLY_VIEW_HINT =
  `This view shows columns that are closed to read-only access, so a read-only connection cannot read ` +
  `it. Read the open columns from the underlying tables instead.`

/** Adds the hint to a permission-denied error, once, so the caller can fix the query. */
const withReadOnlyHint = <T>(result: WrappedResult<T[]>): WrappedResult<T[]> => {
  const error = result.error
  if (error instanceof PgMetaDatabaseError && isMissingPrivilege(error) && !error.message.includes('can only read')) {
    const hint = /permission denied for (?:view|materialized view)\b/i.test(error.message)
      ? READ_ONLY_VIEW_HINT
      : READ_ONLY_HINT
    error.message = `${error.message}. ${hint}`
  }
  return result
}

/** Runs a caller's SQL so that it can only read. */
export async function executeReadOnlySql<T = unknown>({
  caller,
  ...options
}: Pick<QueryOptions, 'query' | 'parameters' | 'headers'> & { caller: Caller }): Promise<
  WrappedResult<T[]>
> {
  await assertReadOnlyAccess()
  let relogged = false
  let refreshed = false
  for (;;) {
    const { key, reader } = readerOf(caller)
    const forget = () => {
      if (readers.get(key) === reader) readers.delete(key)
    }
    let login: Awaited<Reader['login']>
    try {
      login = await reader.login
    } catch (error) {
      forget()
      return { data: undefined, error: error instanceof Error ? error : new Error(String(error)) }
    }
    const result = await executeQuery<T>({
      ...options,
      login: login.role,
      password: login.password,
    })
    // Nothing has run yet when the login itself is refused. Drop the stale login and make a fresh
    // one, once: if a brand-new login is refused too, the error is real, so let it through.
    if (result.error && isUnknownLogin(result.error)) {
      forget()
      if (!relogged) {
        relogged = true
        continue
      }
    }
    // A read refused for a missing privilege: the group's grants are behind a schema or table made
    // since the last login. Refresh the group once and try the same read again.
    if (result.error && isMissingPrivilege(result.error) && !refreshed) {
      refreshed = true
      await refreshReadGroupGrants().catch(() => undefined)
      continue
    }
    return withReadOnlyHint(result)
  }
}
