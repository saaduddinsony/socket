import { assertSelfHosted } from './util'
import { fetchGet } from '@/data/fetchers'
import { PG_META_URL } from '@/lib/constants'
import type { ResponseError } from '@/types'

export type GenerateTypescriptTypesOptions = {
  headers?: HeadersInit
  /** The schemas to describe. Left out: public, graphql_public and storage. */
  includedSchemas?: string[]
}

type GenerateTypescriptTypesResult = {
  types: string
}

/**
 * Generates TypeScript types for the self-hosted Postgres instance via pg-meta service.
 *
 * _Only call this from server-side self-hosted code._
 */
export async function generateTypescriptTypes({
  headers,
  includedSchemas,
}: GenerateTypescriptTypesOptions): Promise<GenerateTypescriptTypesResult | ResponseError> {
  assertSelfHosted()

  if (includedSchemas && includedSchemas.length > 0) {
    return await fetchGet<GenerateTypescriptTypesResult>(
      `${PG_META_URL}/generators/typescript?included_schemas=${encodeURIComponent(includedSchemas.join(','))}`,
      { headers }
    )
  }

  const includedSchema = ['public', 'graphql_public', 'storage'].join(',')

  const excludedSchema = [
    'auth',
    'cron',
    'extensions',
    'graphql',
    'net',
    'pgboss_v12',
    'pgsodium',
    'pgsodium_masks',
    'realtime',
    'supabase_functions',
    'supabase_migrations',
    'vault',
    '_analytics',
    '_realtime',
  ].join(',')

  const response = await fetchGet<GenerateTypescriptTypesResult>(
    `${PG_META_URL}/generators/typescript?included_schema=${includedSchema}&excluded_schemas=${excludedSchema}`,
    { headers }
  )

  return response
}
