// SQL of a caller that may only read: an access token without the right to write, the MCP server
// as it is by default, and anyone who asks for read-only SQL.
//
// It runs as a login of its own that lives for an hour, one for each caller and project, like the
// ones the CLI gets. `supabase_read_only_user` belongs to Socket and stays out of reach.

import {
  callerMarker,
  createReader,
  LOGIN_ROLE_TTL_SECONDS,
  type Caller,
} from './management/login-role'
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

/** Runs a caller's SQL so that it can only read. */
export async function executeReadOnlySql<T = unknown>({
  caller,
  ...options
}: Pick<QueryOptions, 'query' | 'parameters' | 'headers'> & { caller: Caller }): Promise<
  WrappedResult<T[]>
> {
  await assertReadOnlyAccess()
  for (let attempt = 1; ; attempt++) {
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
    // Nothing has run yet when the login itself is refused
    if (result.error && isUnknownLogin(result.error)) {
      forget()
      if (attempt === 1) continue
    }
    return result
  }
}
