import { enrichLintsQuery, getLintsSQL } from '@supabase/pg-meta'
import { paths } from 'api-types'

import { currentStack } from './project-stack'
import { executeQuery } from './query'

// The checks are Supabase's open-source database linter, and each one is explained in
// Supabase's documentation. Socket has no pages of its own for them.
const LINT_DOCS_URL = 'https://supabase.com/docs'

interface GetLintsOptions {
  headers?: HeadersInit
  exposedSchemas?: string
}

/** What Socket and its services keep in a project's database. Nobody can act on a note about it. */
function ownSchemas(): Set<string> {
  const { kind, services } = currentStack()
  const schemas = ['_socket_metadata', '_realtime', 'storage_vectors', 'storage_catalog']
  // The AI service makes this one. Without the service it is somebody's own.
  if (kind === 'default' || services.ai) schemas.push('ai')
  return new Set(schemas)
}

export async function getLints({ headers, exposedSchemas }: GetLintsOptions) {
  const sql = getLintsSQL({ docsUrl: LINT_DOCS_URL })
  const result = await executeQuery<ResponseData[number]>({
    query: enrichLintsQuery(sql, exposedSchemas),
    headers,
  })
  if (!result.data) return result
  const own = ownSchemas()
  return { ...result, data: result.data.filter(({ metadata }) => !own.has(metadata?.schema ?? '')) }
}

export type ResponseData =
  paths['/platform/projects/{ref}/run-lints']['get']['responses']['200']['content']['application/json']
