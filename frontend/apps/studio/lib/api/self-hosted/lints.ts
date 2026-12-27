import { enrichLintsQuery, getLintsSQL } from '@supabase/pg-meta'
import { paths } from 'api-types'

import { executeQuery } from './query'

// The checks are Supabase's open-source database linter, and each one is explained in
// Supabase's documentation. Socket has no pages of its own for them.
const LINT_DOCS_URL = 'https://supabase.com/docs'

interface GetLintsOptions {
  headers?: HeadersInit
  exposedSchemas?: string
}

export async function getLints({ headers, exposedSchemas }: GetLintsOptions) {
  const sql = getLintsSQL({ docsUrl: LINT_DOCS_URL })
  return await executeQuery<ResponseData[number]>({
    query: enrichLintsQuery(sql, exposedSchemas),
    headers,
  })
}

export type ResponseData =
  paths['/platform/projects/{ref}/run-lints']['get']['responses']['200']['content']['application/json']
