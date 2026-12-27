// Custom reports and saved log searches of a project, kept in Socket's own tables in the default
// database. So they are in its backups, and a redeploy never touches them. Saved SQL is not
// here: those are files, see snippets.utils.ts.

import { z } from 'zod'

import { ensureMetadataSchema } from './metadata'
import { SettingsError } from './project-settings'
import { runWithDefaultStack } from './project-stack'
import { executeQuery } from './query'
import { databaseMark } from './server-keys'

const TYPES = ['report', 'log_sql'] as const
export type SavedContentType = (typeof TYPES)[number]
export const isSavedContentType = (type: unknown): type is SavedContentType =>
  TYPES.includes(type as SavedContentType)

const MAX_BYTES = 256 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const chart = z
  .object({
    id: z.string().max(100),
    x: z.number(),
    y: z.number(),
    w: z.number(),
    h: z.number(),
    label: z.string().max(500),
    attribute: z.string().max(200),
  })
  .passthrough()
const period = z.object({
  time_period: z.string().optional(),
  date: z.string().optional(),
})
const CONTENT = {
  report: z.object({
    schema_version: z.literal(1),
    period_start: period,
    period_end: period,
    interval: z.string().max(10),
    layout: z.array(chart).max(200),
  }),
  log_sql: z
    .object({
      sql: z.string(),
      content_id: z.string().optional(),
      schema_version: z.string(),
    })
    .passthrough(),
}

const input = z.object({
  id: z.string().regex(UUID, 'The ID is not valid'),
  type: z.enum(TYPES),
  name: z.string().trim().min(1, 'Give it a name').max(200, 'The name has at most 200 characters'),
  description: z.string().max(2000).nullish(),
  favorite: z.boolean().nullish(),
  content: z.unknown(),
})

let tableReadyFor: string | null = null

async function run<T>(query: string, parameters?: unknown[]): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>({ query, parameters }))
  if (error) throw error
  return data ?? []
}

async function ensureTable() {
  const mark = databaseMark()
  if (tableReadyFor === mark) return
  await ensureMetadataSchema()
  await run(`
    CREATE TABLE IF NOT EXISTS _socket_metadata.saved_content (
      id uuid NOT NULL,
      project_ref text NOT NULL,
      type text NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      favorite boolean NOT NULL DEFAULT false,
      content jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (project_ref, id)
    );
    REVOKE ALL ON _socket_metadata.saved_content FROM anon, authenticated;`)
  tableReadyFor = mark
}

type Row = {
  id: string
  type: SavedContentType
  name: string
  description: string
  favorite: boolean
  content: unknown
  inserted_at: string
  updated_at: string
}

const COLUMNS = `id::text AS id, type, name, description, favorite, content,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS inserted_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`

/** Everybody who can open the project shares its reports, so they have no single owner. */
const OWNER = { id: 1, username: 'socket' }
const toContent = (row: Row) => ({
  ...row,
  visibility: 'project',
  project_id: 1,
  folder_id: null,
  owner_id: OWNER.id,
  owner: OWNER,
  updated_by: OWNER,
})

export async function listSavedContent(
  ref: string,
  type: SavedContentType,
  {
    name,
    limit = 100,
    cursor,
    sort = 'inserted_at',
    order = 'desc',
  }: {
    name?: string
    limit?: number
    cursor?: string
    sort?: 'name' | 'inserted_at'
    order?: 'asc' | 'desc'
  } = {}
) {
  await ensureTable()
  const offset = /^\d{1,6}$/.test(cursor ?? '') ? Number(cursor) : 0
  const size = Math.min(Math.max(limit, 1), 1000)
  const rows = await run<Row>(
    `SELECT ${COLUMNS} FROM _socket_metadata.saved_content
     WHERE project_ref = $1 AND type = $2 AND ($3 = '' OR position(lower($3) in lower(name)) > 0)
     ORDER BY ${sort === 'name' ? 'lower(name)' : 'created_at'} ${order === 'asc' ? 'ASC' : 'DESC'}, id
     LIMIT ${size + 1} OFFSET ${offset}`,
    [ref, type, name?.trim() ?? '']
  )
  return {
    data: rows.slice(0, size).map(toContent),
    cursor: rows.length > size ? String(offset + size) : undefined,
  }
}

export async function getSavedContent(ref: string, id: string) {
  if (!UUID.test(id)) return undefined
  await ensureTable()
  const [row] = await run<Row>(
    `SELECT ${COLUMNS} FROM _socket_metadata.saved_content WHERE project_ref = $1 AND id = $2::uuid`,
    [ref, id]
  )
  return row && toContent(row)
}

export async function saveContent(ref: string, body: unknown) {
  const parsed = input.safeParse(body)
  if (!parsed.success) throw new SettingsError(parsed.error.issues[0].message)
  const { id, type, name, description, favorite } = parsed.data
  const content = CONTENT[type].safeParse(parsed.data.content)
  if (!content.success) throw new SettingsError('This is not something that can be saved here')
  const text = JSON.stringify(content.data)
  if (Buffer.byteLength(text) > MAX_BYTES) throw new SettingsError('This is too large to save', 413)
  await ensureTable()
  const [row] = await run<Row>(
    `INSERT INTO _socket_metadata.saved_content (project_ref, id, type, name, description, favorite, content)
     VALUES ($1, $2::uuid, $3, $4, coalesce($5, ''), coalesce($6::boolean, false), $7::jsonb)
     ON CONFLICT (project_ref, id) DO UPDATE SET
       name = EXCLUDED.name,
       description = coalesce($5, saved_content.description),
       favorite = coalesce($6::boolean, saved_content.favorite),
       content = EXCLUDED.content,
       updated_at = now()
     WHERE saved_content.type = EXCLUDED.type
     RETURNING ${COLUMNS}`,
    [ref, id, type, name, description ?? null, favorite ?? null, text]
  )
  if (!row) throw new SettingsError('Something else is saved with this ID', 409)
  return toContent(row)
}

/** Forgets the reports and saved searches of a project that is removed for good. */
export async function deleteSavedContentOf(ref: string) {
  await ensureTable()
  await run(`DELETE FROM _socket_metadata.saved_content WHERE project_ref = $1`, [ref])
}

/** @returns the IDs that were here. The others may be saved SQL. */
export async function deleteSavedContent(ref: string, ids: string[]): Promise<string[]> {
  await ensureTable()
  const rows = await run<{ id: string }>(
    `DELETE FROM _socket_metadata.saved_content
     WHERE project_ref = $1 AND id = ANY (string_to_array($2, ',')::uuid[]) RETURNING id::text AS id`,
    [ref, ids.filter((id) => UUID.test(id)).join(',')]
  )
  return rows.map(({ id }) => id)
}
