// What the dashboard can do with pipelines.

import { Client } from 'pg'

import { getSocketProjectByRef } from '../metadata'
import { currentStack } from '../project-stack'

import { checkVersion, clickhouseRunner, literal } from './destinations/clickhouse'
import { openHttp } from './destinations/http'
import { connectPostgres } from './destinations/postgres'
import { DestinationError } from './destinations/types'
import {
  removeFromDatabase,
  resetPipeline,
  runnerOf,
  syncPipelines,
  waitingBytesOf,
  withStoppedPipeline,
} from './manager'
import { describeError } from './runner'
import { connectSource, listSourceTables } from './source'
import { deleteRow, getRow, insertRow, listRows, updateRow, type PipelineRow } from './store'
import { openSecrets, sealSecrets } from './secrets'
import { parseHeaderLines, parseWebAddress } from './web'
import {
  CONFIG_SCHEMAS,
  KIND_NAMES,
  PIPELINE_KINDS,
  sameDestination,
  SECRET_FIELDS,
  settingsSchema,
  tableKey,
  type DestinationConfig,
  type Pipeline,
  type PipelineKind,
  type PipelineState,
  type SourceTableInfo,
  type TableRef,
} from '@/lib/pipelines/pipelines'

export class PipelineError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function stateOf(row: PipelineRow): PipelineState {
  if (row.phase === 'ended') return 'ended'
  if (!row.enabled) return 'paused'
  return runnerOf(row.id)?.state ?? 'starting'
}

export function toPublic(row: PipelineRow): Pipeline {
  const runner = runnerOf(row.id)
  const live = runner?.row ?? row
  const state = stateOf(row)
  const secrets = openSecrets(row) ?? {}
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    config: row.config,
    secrets: Object.keys(secrets).filter((name) => secrets[name]),
    tables: row.tables.map((table) => {
      const copied = live.copied[tableKey(table)]
      return { ...table, copied_rows: copied?.rows ?? null, copied: copied?.done ?? false }
    }),
    copy_existing: row.copy_existing,
    max_wal_mb: row.max_wal_mb,
    state,
    message: state === 'paused' ? null : (runner?.message ?? row.message),
    changes_sent: live.changes_sent,
    last_change_at: live.last_change_at,
    waiting_bytes: row.phase === 'active' ? waitingBytesOf(row.id) : null,
    created_at: row.created_at,
  }
}

async function mustGet(ref: string, id: unknown): Promise<PipelineRow> {
  const row = typeof id === 'string' && UUID.test(id) ? await getRow(id, ref) : null
  if (!row) throw new PipelineError(404, 'Pipeline not found')
  return row
}

export async function listPipelines(ref: string): Promise<Pipeline[]> {
  return (await listRows(ref)).map(toPublic)
}

export async function getPipeline(ref: string, id: unknown) {
  return toPublic(await mustGet(ref, id))
}

// ---------------------------------------------------------------------------
// Checking what was sent
// ---------------------------------------------------------------------------

type Issues = { issues: { message: string; path: PropertyKey[] }[] }
const firstIssue = ({ issues }: Issues) => {
  const [{ message, path }] = issues
  return /^(Required|Invalid|Expected)/.test(message)
    ? `${path.join('.') || 'The request'}: ${message}`
    : message
}

function parseKind(kind: unknown): PipelineKind {
  if (PIPELINE_KINDS.includes(kind as PipelineKind)) return kind as PipelineKind
  throw new PipelineError(400, 'Choose where the changes go')
}

/** `kept`: the secrets it already has. A secret field that is not sent keeps its value. */
export function parseConfig(
  kind: PipelineKind,
  input: unknown,
  kept: Record<string, string> = {}
): DestinationConfig {
  const sent = Object.fromEntries(
    Object.entries((input ?? {}) as Record<string, unknown>).filter(
      ([name, value]) =>
        !(SECRET_FIELDS[kind].includes(name) && (value === undefined || value === null))
    )
  )
  const parsed = CONFIG_SCHEMAS[kind].safeParse({ ...kept, ...sent })
  if (!parsed.success) throw new PipelineError(400, firstIssue(parsed.error))
  const config = { ...parsed.data, kind } as DestinationConfig
  if (config.kind !== 'postgres') {
    const url = parseWebAddress(config.url)
    if (config.kind === 'clickhouse' && /[:\0\r\n]/.test(config.user)) {
      throw new PipelineError(400, 'The user name of ClickHouse cannot have a colon in it')
    }
    config.url = url.href
  }
  if (config.kind === 'http') parseHeaderLines(config.headers)
  return config
}

/** Splits a destination into what may be shown and what is kept encrypted */
export function splitConfig({ kind, ...config }: DestinationConfig) {
  const secrets: Record<string, string> = {}
  const open: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(config)) {
    if (!SECRET_FIELDS[kind].includes(name)) open[name] = value
    else if (value) secrets[name] = String(value)
  }
  return { open, secrets }
}

async function onSource<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = await connectSource(currentStack())
  try {
    return await work(client)
  } finally {
    await client.end().catch(() => {})
  }
}

/** A project of the old kind is one schema of the default database, and sees only that one */
async function onlySchemaOf(ref: string) {
  if (ref === 'default' || currentStack().kind === 'stack') return undefined
  const project = await getSocketProjectByRef(ref)
  return project?.db_schema && project.db_schema !== 'public' ? project.db_schema : undefined
}

export async function getSourceTables(ref: string): Promise<SourceTableInfo[]> {
  const onlySchema = await onlySchemaOf(ref)
  return onSource((client) => listSourceTables(client, onlySchema))
}

/** Checked on the server: a table that cannot be followed would refuse updates of the app */
async function checkTables(ref: string, kind: PipelineKind, tables: TableRef[]) {
  const usable = new Map((await getSourceTables(ref)).map((table) => [tableKey(table), table]))
  for (const table of tables) {
    const known = usable.get(tableKey(table))
    const name = `${table.schema}.${table.name}`
    if (!known) throw new PipelineError(400, `There is no table ${name} that a pipeline can take`)
    if (known.problem) {
      throw new PipelineError(400, `${name} cannot be in a pipeline. ${known.problem}`)
    }
  }
  const clash = kind === 'http' ? null : sameDestination(tables)
  if (clash) {
    const [a, b] = clash.map(({ schema, name }) => `${schema}.${name}`)
    throw new PipelineError(
      400,
      `${a} and ${b} would get the same name at the destination. Put them in two pipelines`
    )
  }
}

/** Reaches the destination with these settings and says what is wrong, if anything. */
export async function testDestination(ref: string, config: DestinationConfig): Promise<void> {
  try {
    if (config.kind === 'postgres') {
      const client = await connectPostgres(config)
      try {
        const { rows } = await client.query<{ allowed: boolean }>(
          `SELECT CASE WHEN n.oid IS NULL THEN has_database_privilege(current_database(), 'CREATE')
                       ELSE has_schema_privilege(n.oid, 'CREATE') AND has_schema_privilege(n.oid, 'USAGE') END AS allowed
           FROM (SELECT 1) one LEFT JOIN pg_namespace n ON n.nspname = $1`,
          [config.schema]
        )
        if (!rows[0].allowed) {
          throw new DestinationError(
            `The user ${config.user} may not make tables in the schema ${config.schema}`
          )
        }
      } finally {
        await client.end().catch(() => {})
      }
    } else if (config.kind === 'clickhouse') {
      const run = clickhouseRunner(config, { once: true })
      await checkVersion(run)
      const found = await run(
        `SELECT count() FROM system.databases WHERE name = ${literal(config.database)}`
      )
      if (found.trim() !== '1') {
        throw new DestinationError(`There is no database ${config.database}`)
      }
    } else {
      // A request without changes: the receiver sees who is calling and has nothing to do
      await openHttp({ id: 'test', name: 'Connection test', project: ref }, config, {
        once: true,
      }).flush([])
    }
  } catch (error) {
    if (error instanceof PipelineError) throw error
    throw new PipelineError(400, describeError(error))
  }
}

// ---------------------------------------------------------------------------
// Changing
// ---------------------------------------------------------------------------

const startInBackground = () =>
  void syncPipelines().catch((error) => console.error('Could not start the pipelines:', error))

const asObject = (body: unknown) => (body ?? {}) as Record<string, unknown>

export async function createPipeline(ref: string, body: unknown): Promise<Pipeline> {
  const input = asObject(body)
  const kind = parseKind(input.kind)
  const settings = settingsSchema.safeParse(input)
  if (!settings.success) throw new PipelineError(400, firstIssue(settings.error))
  const config = parseConfig(kind, input.config)
  await checkTables(ref, kind, settings.data.tables)
  await testDestination(ref, config)
  const { open, secrets } = splitConfig(config)
  const row = await insertRow({ ...settings.data, project_ref: ref, kind, config: open, secrets })
  startInBackground()
  return toPublic(row)
}

export async function testConfig(ref: string, body: unknown) {
  const input = asObject(body)
  const row = input.id === undefined ? null : await mustGet(ref, input.id)
  const kind = row?.kind ?? parseKind(input.kind)
  const kept = keptSecrets(row, kind, input.config)
  await testDestination(ref, parseConfig(kind, input.config, kept))
  return { ok: true }
}

/**
 * The secrets a pipeline has, but only while it still goes to the same place. Otherwise
 * somebody who may not see a password could have it sent to an address of their own.
 */
function keptSecrets(row: PipelineRow | null, kind: PipelineKind, input: unknown) {
  const kept = row ? openSecrets(row) : null
  if (!row || !kept) return {}
  const next = asObject(input)
  const same = (name: string) =>
    next[name] === undefined || String(next[name]).trim() === String(row.config[name] ?? '')
  const isSamePlace =
    kind === 'postgres' ? same('host') && same('port') && same('user') && same('ssl') : same('url')
  return isSamePlace ? kept : {}
}

export async function updatePipeline(ref: string, id: unknown, body: unknown): Promise<Pipeline> {
  const row = await mustGet(ref, id)
  const input = asObject(body)
  const settings = settingsSchema.safeParse({
    name: row.name,
    tables: row.tables,
    max_wal_mb: row.max_wal_mb,
    copy_existing: row.copy_existing,
    ...input,
  })
  if (!settings.success) throw new PipelineError(400, firstIssue(settings.error))
  const { name, tables, max_wal_mb } = settings.data
  if (input.tables !== undefined) await checkTables(ref, row.kind, tables)

  let destination: Parameters<typeof updateRow>[1] = {}
  if (input.config !== undefined) {
    const config = parseConfig(row.kind, input.config, keptSecrets(row, row.kind, input.config))
    await testDestination(ref, config)
    const { open, secrets } = splitConfig(config)
    destination = {
      config: open,
      secrets: sealSecrets(secrets, { ...row, config: open }),
      message: null,
    }
    // Another place has none of the rows yet
    const isNewPlace = Object.keys({ ...open, ...row.config }).some(
      (field) => field !== 'ssl' && field !== 'user' && open[field] !== row.config[field]
    )
    if (isNewPlace && row.phase !== 'new') {
      throw new PipelineError(
        400,
        `This pipeline already sent rows to ${KIND_NAMES[row.kind]}. For another place, make a new pipeline`
      )
    }
  }
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : row.enabled

  await withStoppedPipeline(row.id, async () => {
    // As the runner left it, not as it was when the page was opened
    const now = await mustGet(ref, id)
    const wanted = new Set(tables.map(tableKey))
    const copied = Object.fromEntries(Object.entries(now.copied).filter(([key]) => wanted.has(key)))
    await updateRow(row.id, { name, tables, max_wal_mb, enabled, copied, ...destination })
  })
  return getPipeline(ref, id)
}

export async function startOver(ref: string, id: unknown): Promise<Pipeline> {
  const row = await mustGet(ref, id)
  await withStoppedPipeline(row.id, () => resetPipeline(row))
  return getPipeline(ref, id)
}

/** The rows at the destination stay. Only the pipeline and what is kept for it go. */
export async function deletePipeline(ref: string, id: unknown) {
  const row = await mustGet(ref, id)
  await withStoppedPipeline(row.id, async () => {
    await removeFromDatabase(row)
    await deleteRow(row.id)
  })
  return {}
}
