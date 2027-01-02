// Read-only management routes the Supabase CLI and tools reach at /v1, beyond the core set in
// ./api.ts. Each answers from the same stack the other database routes use; the caller's token
// scope and which projects it may reach are checked in ./api.ts before the handler runs.

import { fetchGet } from '@/data/fetchers'
import { PG_META_URL } from '@/lib/constants'
import { INTERNAL_SCHEMAS } from '@/lib/constants/internal-schemas'
import { ResponseError } from '@/types'

import { getMigration } from '../migrations'
import { currentStack } from '../project-stack'
import { pgMetaHeaders } from '../util'
import { ManagementError, type Route } from './types'

// Schemas Socket keeps to itself: the dashboard's own protected-schema list (the one source, so the
// two never drift — it already covers the `ai` service, _socket_metadata, the queue and storage
// internals, etc.), plus the supabase analytics/realtime internals and Postgres's own catalogs that
// are not a project's data. database/context never names a table in any of these.
const HIDDEN_SCHEMAS = new Set<string>([
  ...INTERNAL_SCHEMAS,
  '_analytics',
  '_realtime',
  'information_schema',
  'pg_catalog',
  'pg_toast',
])

/** A GET against one of the project's own services (REST, Storage), with the service key. */
async function serviceGet(path: string, accept?: string): Promise<{ status: number; body: unknown }> {
  const { apiUrl, serviceKey } = currentStack()
  if (!apiUrl) throw new ManagementError(503, 'The project services are not reachable')
  let response: Response
  try {
    response = await fetch(`${apiUrl}${path}`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        ...(accept ? { Accept: accept } : {}),
      },
    })
  } catch {
    throw new ManagementError(502, 'The project service could not be reached')
  }
  const text = await response.text()
  let body: unknown = text
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // Keep the text as-is when it is not JSON
  }
  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'message' in body
        ? String((body as { message: unknown }).message)
        : 'The project service did not answer as expected'
    throw new ManagementError(response.status >= 400 ? response.status : 502, message)
  }
  return { status: response.status, body }
}

/** The schema a pg-meta row belongs to, under either of the field names pg-meta uses. */
const schemaOf = (row: unknown): string =>
  row && typeof row === 'object'
    ? String((row as { schema?: unknown; name?: unknown }).schema ?? '')
    : ''

async function pgMeta<T = unknown>(path: string): Promise<T> {
  const answer = await fetchGet<T>(`${PG_META_URL}${path}`, { headers: pgMetaHeaders({}) })
  if (answer instanceof ResponseError) {
    throw new ManagementError(answer.code && answer.code >= 400 ? answer.code : 502, answer.message)
  }
  return answer
}

export const readRoutes: Route[] = [
  {
    method: 'GET',
    path: '/projects/{ref}/storage/buckets',
    needs: 'projects_read',
    // Storage answers with the project's buckets in the shape the CLI expects
    handle: async () => ({ body: (await serviceGet('/storage/v1/bucket')).body }),
  },
  {
    method: 'GET',
    path: '/projects/{ref}/database/openapi',
    needs: 'database_read',
    // PostgREST's own OpenAPI, which already covers only the exposed schemas (no internal ones),
    // so the CLI need not query /rest/v1/ with a key of its own
    handle: async () => ({
      body: (await serviceGet('/rest/v1/', 'application/openapi+json')).body,
    }),
  },
  {
    method: 'GET',
    path: '/projects/{ref}/database/context',
    needs: 'database_read',
    // Database metadata for tools: the project's own schemas and tables, never Socket's internal
    // ones. pg-meta is asked to leave them out, and anything it returns is filtered again here so
    // an internal schema can never slip through.
    handle: async () => {
      const excluded = [...HIDDEN_SCHEMAS].join(',')
      const [schemas, tables] = await Promise.all([
        pgMeta<unknown[]>(`/schemas?excluded_schemas=${encodeURIComponent(excluded)}`),
        pgMeta<unknown[]>(
          `/tables?excluded_schemas=${encodeURIComponent(excluded)}&include_columns=true`
        ),
      ])
      const keep = (rows: unknown[], field: 'name' | 'schema') =>
        (Array.isArray(rows) ? rows : []).filter((row) => {
          const value =
            field === 'name'
              ? String((row as { name?: unknown })?.name ?? '')
              : schemaOf(row)
          return value !== '' && !HIDDEN_SCHEMAS.has(value)
        })
      return { body: { schemas: keep(schemas, 'name'), tables: keep(tables, 'schema') } }
    },
  },
  {
    method: 'GET',
    path: '/projects/{ref}/database/migrations/{version}',
    needs: 'database_read',
    handle: async ({ params }) => {
      const { data, error } = await getMigration(params.version, { headers: pgMetaHeaders({}) })
      if (error) throw error
      if (!data) throw new ManagementError(404, 'No migration has that version')
      // A read token gets the version and name only, never `statements` — the migration's own SQL,
      // which can carry a password from ALTER ROLE / CREATE USER MAPPING and the like. This is the
      // only route that reads a single migration's detail; the SQL is otherwise reachable only by
      // running SELECT ... FROM supabase_migrations.schema_migrations through the database/query
      // routes, where a read-only token runs as the read-only login, which keeps that column closed.
      const { statements: _statements, ...readable } = data
      return { body: readable }
    },
  },
]
