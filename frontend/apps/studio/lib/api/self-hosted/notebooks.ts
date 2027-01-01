// Notebooks of a project, kept in Socket's own tables in the default database. That puts
// them in every backup of that database, and a redeploy never touches them.

import type { z } from 'zod'

import { ensureMetadataSchema } from './metadata'
import { runWithDefaultStack } from './project-stack'
import { executeProjectSql } from './project-role'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'
import { executeReadOnlySql } from './read-only-sql'
import { databaseMark } from './server-keys'
import { PgMetaDatabaseError } from './types'
import {
  cellsSchema,
  descriptionSchema,
  MAX_NOTEBOOK_BYTES,
  MAX_ROWS,
  nameSchema,
  parseTimestamp,
  type Notebook,
  type NotebookCell,
  type NotebookSummary,
} from '@/lib/notebooks/notebook'

export class NotebookError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COLUMNS = 'id, name, description, content, version, created_at, updated_at'

// The database the table was prepared in, see `databaseMark`
let tableReadyFor: string | null = null

async function run<T>(options: QueryOptions): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() => executeProjectQuery<T>(options))
  if (error) throw error
  return data ?? []
}

async function ensureTable() {
  const mark = databaseMark()
  if (tableReadyFor === mark) return
  await ensureMetadataSchema()
  await run({
    query: `
      CREATE TABLE IF NOT EXISTS _socket_metadata.notebooks (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_ref text NOT NULL,
        name text NOT NULL,
        description text NOT NULL DEFAULT '',
        content jsonb NOT NULL DEFAULT '[]'::jsonb,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS notebooks_project_ref_idx
        ON _socket_metadata.notebooks (project_ref, updated_at DESC);
      REVOKE ALL ON _socket_metadata.notebooks FROM anon, authenticated;`,
  })
  tableReadyFor = mark
}

type NotebookRow = Omit<Notebook, 'cells'> & { content: NotebookCell[] }

/** Postgres writes times in a way that browsers read differently, so they leave as ISO */
const withIsoTimes = <T extends { created_at: string; updated_at: string }>(row: T): T => ({
  ...row,
  created_at: new Date(parseTimestamp(row.created_at)).toISOString(),
  updated_at: new Date(parseTimestamp(row.updated_at)).toISOString(),
})

const fromRow = ({ content, ...row }: NotebookRow): Notebook => ({
  ...withIsoTimes(row),
  cells: content,
})

export type NotebookInput = { name?: string; description?: string; cells?: NotebookCell[] }

/** Checks what the dashboard sent. Only the fields that were sent are in the answer. */
export function parseNotebookInput(body: unknown): NotebookInput {
  const raw = (body ?? {}) as Record<string, unknown>
  const input: NotebookInput = {}
  const read = <T>(
    result: { success: true; data: T } | { success: false; error: z.ZodError }
  ): T => {
    if (result.success) return result.data
    throw new NotebookError(400, result.error.issues[0]?.message ?? 'This notebook is not valid')
  }
  if (raw.name !== undefined) input.name = read(nameSchema.safeParse(raw.name))
  if (raw.description !== undefined) {
    input.description = read(descriptionSchema.safeParse(raw.description))
  }
  if (raw.cells !== undefined) {
    input.cells = read(cellsSchema.safeParse(raw.cells))
    if (Buffer.byteLength(JSON.stringify(input.cells)) > MAX_NOTEBOOK_BYTES) {
      throw new NotebookError(413, 'A notebook holds at most 1 MB of queries and notes')
    }
  }
  return input
}

function assertId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !UUID.test(id)) throw new NotebookError(404, 'Notebook not found')
}

export async function listNotebooks(ref: string): Promise<NotebookSummary[]> {
  await ensureTable()
  const rows = await run<NotebookSummary>({
    query: `
      SELECT id, name, description, jsonb_array_length(content) AS cell_count, created_at, updated_at
      FROM _socket_metadata.notebooks WHERE project_ref = $1 ORDER BY updated_at DESC`,
    parameters: [ref],
  })
  return rows.map(withIsoTimes)
}

export async function getNotebook(ref: string, id: unknown): Promise<Notebook> {
  assertId(id)
  await ensureTable()
  const [row] = await run<NotebookRow>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.notebooks WHERE id = $1::uuid AND project_ref = $2`,
    parameters: [id, ref],
  })
  if (!row) throw new NotebookError(404, 'Notebook not found')
  return fromRow(row)
}

export async function createNotebook(ref: string, input: NotebookInput): Promise<Notebook> {
  if (!input.name) throw new NotebookError(400, 'Give the notebook a name')
  await ensureTable()
  const [row] = await run<NotebookRow>({
    query: `
      INSERT INTO _socket_metadata.notebooks (project_ref, name, description, content)
      VALUES ($1, $2, $3, $4::jsonb) RETURNING ${COLUMNS}`,
    parameters: [ref, input.name, input.description ?? '', JSON.stringify(input.cells ?? [])],
  })
  return fromRow(row)
}

/** Saves only over the version the sender had open. Somebody else's save is never lost. */
export async function updateNotebook(
  ref: string,
  id: unknown,
  input: NotebookInput,
  version: unknown
): Promise<Notebook> {
  assertId(id)
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw new NotebookError(400, 'Send the version of the notebook you are saving over')
  }
  await ensureTable()
  const [row] = await run<NotebookRow>({
    query: `
      UPDATE _socket_metadata.notebooks
      SET name = coalesce($4, name),
          description = coalesce($5, description),
          content = coalesce($6::jsonb, content),
          version = version + 1,
          updated_at = now()
      WHERE id = $1::uuid AND project_ref = $2 AND version = $3::integer
      RETURNING ${COLUMNS}`,
    parameters: [
      id,
      ref,
      version,
      input.name ?? null,
      input.description ?? null,
      input.cells ? JSON.stringify(input.cells) : null,
    ],
  })
  if (row) return fromRow(row)
  await getNotebook(ref, id)
  throw new NotebookError(409, 'This notebook was changed somewhere else since you opened it')
}

export async function deleteNotebook(ref: string, id: unknown): Promise<void> {
  assertId(id)
  await ensureTable()
  const rows = await run({
    query: `DELETE FROM _socket_metadata.notebooks WHERE id = $1::uuid AND project_ref = $2 RETURNING id`,
    parameters: [id, ref],
  })
  if (rows.length === 0) throw new NotebookError(404, 'Notebook not found')
}

// ---------------------------------------------------------------------------
// Running a query cell
// ---------------------------------------------------------------------------

export type CellResult = {
  rows: Record<string, unknown>[]
  /** More rows came back than a cell shows */
  truncated: boolean
  duration_ms: number
}

/**
 * Runs one query on the database of the current project. Without `allowChanges` it runs as
 * the read-only database user, so running a whole notebook again can never change data. With
 * it, as the owner of the project.
 */
export async function runCell(sql: unknown, allowChanges: boolean): Promise<CellResult> {
  if (typeof sql !== 'string' || !sql.trim()) throw new NotebookError(400, 'This cell is empty')
  const started = Date.now()
  const query = withRowLimit(sql, MAX_ROWS + 1)
  // Read-only cells run as a scoped reader login that cannot reach secrets, not the shared
  // read-only user (which carries pg_read_all_data). Cells with changes run as the project owner.
  const { data, error } = allowChanges
    ? await executeProjectSql<Record<string, unknown>>({ query, readOnly: false })
    : await executeReadOnlySql<Record<string, unknown>>({ query, caller: 'notebook' })
  if (error) {
    if (error instanceof PgMetaDatabaseError) throw error
    // The tools service answers without a database error when it gave up waiting
    if (Date.now() - started > 30_000) {
      throw new NotebookError(504, 'The query took too long and was given up. Try reading less.')
    }
    console.error('A notebook query failed outside the database:', error)
    throw new NotebookError(502, 'The database did not answer. Try again.')
  }
  const rows = Array.isArray(data) ? data : []
  return {
    rows: rows.slice(0, MAX_ROWS),
    truncated: rows.length > MAX_ROWS,
    duration_ms: Date.now() - started,
  }
}

/**
 * Adds a limit to a plain single SELECT that has none, so that a big table is not read
 * whole. Anything less plain runs as it was written, and its answer is cut off afterwards.
 */
export function withRowLimit(sql: string, limit: number): string {
  const body = sql.trim().replace(/;\s*$/, '')
  const plain =
    /^select\s/i.test(body) &&
    !body.includes(';') &&
    !body.includes('--') &&
    !body.includes('/*') &&
    !/\b(limit|fetch|for\s+(update|share|no\s+key|key\s+share)|into)\b/i.test(body)
  return plain ? `${body}\nlimit ${limit}` : sql
}
