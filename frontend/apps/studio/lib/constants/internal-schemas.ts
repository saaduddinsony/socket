import { QUEUES_SCHEMA } from '@supabase/pg-meta'

/**
 * The schemas Socket runs for itself, which are not a project's own data. This is the one source
 * of truth: the dashboard's protected-schema hook re-exports it, and the self-hosted management
 * API's database/context route excludes it, so the two can never drift apart again.
 *
 * Plain data only (no React or data-layer imports), so server code can import it too.
 */
export const INTERNAL_SCHEMAS = [
  '_socket_guard',
  '_socket_metadata',
  'ai',
  'auth',
  'cron',
  'etl',
  'extensions',
  'information_schema',
  'net',
  'pgsodium',
  'pgsodium_masks',
  'pgboss_v12',
  'pgbouncer',
  'pgtle',
  'pgmq',
  'realtime',
  'socket',
  'storage',
  'storage_catalog',
  'storage_vectors',
  'supabase_functions',
  'supabase_migrations',
  'vault',
  'graphql',
  'graphql_public',
  QUEUES_SCHEMA,
]
