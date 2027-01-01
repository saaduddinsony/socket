import * as Sentry from '@sentry/nextjs'

import { constructHeaders } from '../apiHelpers'
import { currentStack, stackConnectionString } from './project-stack'
import { databaseErrorSchema, PgMetaDatabaseError, WrappedResult } from './types'
import { assertSelfHosted, encryptString, getConnectionString } from './util'
import { POSTGRES_USER_READ_ONLY } from './constants'
import { PG_META_URL } from '@/lib/constants/index'

// A read refused because the connection lacks a privilege: a table or schema the read group has not
// been granted yet (made since the last refresh, or in a database not refreshed yet). Matched by the
// SQLSTATE 42501 (insufficient_privilege) alone — pg-meta always carries the code, so a function that
// merely raises the words "permission denied" with its own code is not mistaken for this.
const isMissingPrivilege = (error: unknown) =>
  error instanceof PgMetaDatabaseError && error.code === '42501'

export type QueryOptions = {
  query: string
  parameters?: unknown[]
  readOnly?: boolean
  /** SQL of a person, not of Socket. Use `executeProjectSql`, which gets the database ready first. */
  asOwner?: boolean
  /** A login of the project's database, in place of the three above, and where it looks for names */
  login?: string
  /** Of that login, when it is not the one of Socket's own logins */
  password?: string
  searchPath?: string
  /** Numbers with a floating point whole. Without it the database writes 15 digits of 17, and 6 of 9 */
  exactNumbers?: boolean
  headers?: HeadersInit
}

/**
 * Executes a SQL query against the self-hosted Postgres instance via pg-meta service.
 *
 * _Only call this from server-side self-hosted code._
 */
export async function executeQuery<T = unknown>({
  query,
  parameters,
  readOnly = false,
  asOwner = false,
  login,
  password,
  searchPath,
  exactNumbers = false,
  headers,
}: QueryOptions): Promise<WrappedResult<T[]>> {
  assertSelfHosted()

  const connectionString = login
    ? `${stackConnectionString(login, currentStack(), password)}${searchPath ? `?options=${encodeURIComponent(`-c search_path=${searchPath}`)}` : ''}`
    : getConnectionString({ readOnly, asOwner, exactNumbers })
  const connectionStringEncrypted = encryptString(connectionString)

  const requestBody: { query: string; parameters?: unknown[] } = { query }
  if (parameters !== undefined) {
    requestBody.parameters = parameters
  }

  const attempt = () =>
    Sentry.startSpan({ name: 'pg-meta.query', op: 'db.query' }, async (span) => {
      const response = await fetch(`${PG_META_URL}/query`, {
        method: 'POST',
        headers: constructHeaders({
          ...headers,
          'Content-Type': 'application/json',
          'x-connection-encrypted': connectionStringEncrypted,
        }),
        body: JSON.stringify(requestBody),
      })

      try {
        const result = await response.json()

        if (!response.ok) {
          const { message, code, formattedError } = databaseErrorSchema.parse(result)
          span.setAttribute('db.error', 1)
          span.setAttribute('db.status_code', response.status)
          const error = new PgMetaDatabaseError(message, code, response.status, formattedError)
          return { data: undefined, error } as WrappedResult<T[]>
        }

        span.setAttribute('db.status_code', response.status)
        return { data: result, error: undefined } as WrappedResult<T[]>
      } catch (error) {
        span.setAttribute('db.error', 1)
        if (error instanceof Error) {
          return { data: undefined, error } as WrappedResult<T[]>
        }
        throw error
      }
    })

  let result = await attempt()
  // A connection as the read-only group may be refused for a privilege the group is missing because a
  // table or schema was made since it was last refreshed, or the database has not been refreshed yet.
  // Refresh the group's grants once and try again, so every path that reads as the group heals on its
  // own rather than depending on setup having run first. Other connections keep their own handling.
  const asReadOnlyUser = readOnly || login === POSTGRES_USER_READ_ONLY
  if (asReadOnlyUser && isMissingPrivilege(result.error)) {
    try {
      const { refreshReadGroupGrants } = await import('./management/login-role')
      await refreshReadGroupGrants()
    } catch {
      // best effort: the retry still runs, and a real refusal stays refused
    }
    result = await attempt()
  }
  return result
}
