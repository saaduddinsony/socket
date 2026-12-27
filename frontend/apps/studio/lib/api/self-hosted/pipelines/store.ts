// Pipelines as they are kept in Socket's own tables, in the default database.

import { ensureMetadataSchema } from '../metadata'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery, type QueryOptions } from '../query'
import { openSecrets, sealSecrets, type Secrets } from './secrets'
import type { DestinationConfig, PipelineKind, TableRef } from '@/lib/pipelines/pipelines'

/**
 * new     nothing is kept in the project's database yet
 * active  the database keeps changes for it (it has a replication slot)
 * ended   the changes it still needed are gone, so it has to start over
 */
export type Phase = 'new' | 'active' | 'ended'

export type PipelineRow = {
  id: string
  project_ref: string
  name: string
  kind: PipelineKind
  config: Record<string, unknown>
  secrets: string
  tables: TableRef[]
  copy_existing: boolean
  max_wal_mb: number
  enabled: boolean
  phase: Phase
  message: string | null
  /** Where in the change stream it began */
  start_lsn: string | null
  /** Rows sent per table (by `tableKey`), and whether that is all of them */
  copied: Record<string, { rows: number; done: boolean }>
  changes_sent: number
  last_change_at: string | null
  created_at: string
}

async function run<T>(options: QueryOptions): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>(options))
  if (error) throw error
  return data ?? []
}

/**
 * Whether anybody ever made a pipeline here. Asked each time and not remembered: restoring
 * the default project from an older backup can take the table away under a running Studio.
 */
export async function pipelinesInUse(): Promise<boolean> {
  const [row] = await run<{ there: boolean }>({
    query: `SELECT to_regclass('_socket_metadata.pipelines') IS NOT NULL AS there`,
  })
  return row?.there ?? false
}

export async function ensurePipelinesTable() {
  await ensureMetadataSchema()
  await run({
    query: `
      CREATE TABLE IF NOT EXISTS _socket_metadata.pipelines (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_ref text NOT NULL,
        name text NOT NULL,
        kind text NOT NULL,
        config jsonb NOT NULL,
        secrets text NOT NULL,
        tables jsonb NOT NULL,
        copy_existing boolean NOT NULL DEFAULT true,
        max_wal_mb integer NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        phase text NOT NULL DEFAULT 'new',
        message text,
        start_lsn text,
        copied jsonb NOT NULL DEFAULT '{}'::jsonb,
        changes_sent bigint NOT NULL DEFAULT 0,
        last_change_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS pipelines_project_ref_idx
        ON _socket_metadata.pipelines (project_ref);
      -- Addresses and user names of other databases
      REVOKE ALL ON _socket_metadata.pipelines FROM PUBLIC, anon, authenticated;`,
  })
}

const COLUMNS = `id, project_ref, name, kind, config, secrets, tables, copy_existing, max_wal_mb, enabled,
  phase, message, start_lsn, copied, changes_sent::float8 AS changes_sent,
  to_char(last_change_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_change_at,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`

export async function listRows(projectRef?: string): Promise<PipelineRow[]> {
  if (!(await pipelinesInUse())) return []
  return run<PipelineRow>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.pipelines
            WHERE $1::text IS NULL OR project_ref = $1 ORDER BY created_at`,
    parameters: [projectRef ?? null],
  })
}

export async function getRow(id: string, projectRef?: string): Promise<PipelineRow | null> {
  if (!(await pipelinesInUse())) return null
  const [row] = await run<PipelineRow>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.pipelines
            WHERE id = $1::uuid AND ($2::text IS NULL OR project_ref = $2)`,
    parameters: [id, projectRef ?? null],
  })
  return row ?? null
}

export async function insertRow(
  row: Pick<
    PipelineRow,
    'project_ref' | 'name' | 'kind' | 'config' | 'tables' | 'copy_existing' | 'max_wal_mb'
  > & { secrets: Secrets }
): Promise<PipelineRow> {
  await ensurePipelinesTable()
  const [created] = await run<PipelineRow>({
    query: `
      INSERT INTO _socket_metadata.pipelines
        (project_ref, name, kind, config, secrets, tables, copy_existing, max_wal_mb)
      VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7::boolean, $8::integer) RETURNING ${COLUMNS}`,
    parameters: [
      row.project_ref,
      row.name,
      row.kind,
      JSON.stringify(row.config),
      sealSecrets(row.secrets),
      JSON.stringify(row.tables),
      row.copy_existing,
      row.max_wal_mb,
    ],
  })
  return created
}

type Changeable = Omit<PipelineRow, 'id' | 'project_ref' | 'kind' | 'created_at' | 'secrets'> & {
  secrets: Secrets
}
const CASTS: Record<keyof Changeable, string> = {
  name: 'text',
  config: 'jsonb',
  secrets: 'text',
  tables: 'jsonb',
  copy_existing: 'boolean',
  max_wal_mb: 'integer',
  enabled: 'boolean',
  phase: 'text',
  message: 'text',
  start_lsn: 'text',
  copied: 'jsonb',
  changes_sent: 'bigint',
  last_change_at: 'timestamptz',
}

export async function updateRow(id: string, changes: Partial<Changeable>): Promise<void> {
  const names = (Object.keys(changes) as (keyof Changeable)[]).filter((name) => name in CASTS)
  if (names.length === 0) return
  const values = names.map((name) => {
    const value = changes[name]
    if (name === 'secrets') return sealSecrets(value as Secrets)
    return CASTS[name] === 'jsonb' ? JSON.stringify(value) : value
  })
  await run({
    query: `UPDATE _socket_metadata.pipelines
            SET ${names.map((name, i) => `${name} = $${i + 2}::${CASTS[name]}`).join(', ')}
            WHERE id = $1::uuid`,
    parameters: [id, ...values],
  })
}

export async function deleteRow(id: string) {
  await run({
    query: `DELETE FROM _socket_metadata.pipelines WHERE id = $1::uuid`,
    parameters: [id],
  })
}

/** For a project that was deleted. What its database kept for them is let go of by the manager. */
export async function deleteRowsOf(projectRef: string) {
  if (!(await pipelinesInUse())) return
  await run({
    query: `DELETE FROM _socket_metadata.pipelines WHERE project_ref = $1`,
    parameters: [projectRef],
  })
}

/** The destination with its password, or null when this install cannot read it any more */
export function configOf(row: Pick<PipelineRow, 'kind' | 'config' | 'secrets'>) {
  const secrets = openSecrets(row.secrets)
  if (!secrets) return null
  return { ...row.config, ...secrets, kind: row.kind } as DestinationConfig
}
