// The project's own database, as a pipeline reads it.
//
// The change stream is read with plain SQL (`pg_logical_slot_peek_binary_changes`) and let
// go of (`pg_replication_slot_advance`) only after the destination has the changes. So a
// stop at any moment sends some changes again, and never leaves one out.

import { Client, escapeIdentifier, escapeLiteral } from 'pg'

import { POSTGRES_USER_READ_WRITE } from '../constants'
import type { ProjectStack } from '../project-stack'
import type { Change, Row, SourceColumn, SourceTable } from './changes'
import { keyText } from './changes'
import { formatLsn, parseLsn, parsePgOutput, type RelationMessage, type Tuple } from './pgoutput'
import { tableKey, type SourceTableInfo, type TableRef } from '@/lib/pipelines/pipelines'

/** Socket finds what it made by these names, and touches nothing else */
export const slotName = (pipelineId: string) => `socket_${pipelineId.replaceAll('-', '')}`
export const publicationName = slotName
export const SLOT_NAME_PATTERN = '^socket_[0-9a-f]{32}$'

/** Schemas of Socket and its services. Their tables hold passwords, sessions and settings. */
const SYSTEM_SCHEMAS = [
  'information_schema',
  '_analytics',
  '_realtime',
  '_socket_metadata',
  '_supavisor',
  'ai',
  'auth',
  'cron',
  'extensions',
  'graphql',
  'graphql_public',
  'net',
  'pgbouncer',
  'pgmq',
  'pgsodium',
  'pgsodium_masks',
  'realtime',
  'storage',
  'supabase_functions',
  'supabase_migrations',
  'vault',
]

const FETCH_ROWS = 200
const COPY_ROWS = 1000
/** Reading stops at the end of the transaction that passes this many changes */
const CHANGES_PER_READ = 20_000
export const BATCH_CHANGES = 2000
export const BATCH_BYTES = 8 * 1024 * 1024

/** The changes this pipeline still needed are gone. Only starting over helps. */
export class StreamLostError extends Error {}

export async function connectSource(stack: ProjectStack, signal?: AbortSignal): Promise<Client> {
  const client = new Client({
    host: stack.postgresHost,
    port: stack.postgresPort,
    database: stack.postgresDatabase,
    user: POSTGRES_USER_READ_WRITE,
    password: stack.postgresPassword,
    application_name: 'socket-pipeline',
    // A superuser never calls a function that a person made by the name of one of PostgreSQL
    options: '-c search_path=pg_catalog',
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
  })
  client.on('error', () => {})
  signal?.addEventListener('abort', () => void client.end().catch(() => {}), { once: true })
  await client.connect()
  // Every value leaves as text, in the one form both sides agree on
  await client.query(
    `SET datestyle = 'ISO, YMD'; SET intervalstyle = 'postgres'; SET timezone = 'UTC';
     SET extra_float_digits = 3; SET bytea_output = 'hex'; SET client_encoding = 'UTF8';
     SET statement_timeout = 0; SET idle_in_transaction_session_timeout = 0`
  )
  return client
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

type TableRow = {
  oid: number
  schema: string
  name: string
  rows_estimate: string
  identity: string
  key: string[] | null
}

/** `onlySchema`: for a project that is one schema of the default database */
export async function listSourceTables(
  client: Pick<Client, 'query'>,
  onlySchema?: string
): Promise<SourceTableInfo[]> {
  const { rows } = await client.query<TableRow>(
    `SELECT c.oid::int8 AS oid, n.nspname AS schema, c.relname AS name,
            greatest(c.reltuples, 0)::bigint AS rows_estimate, c.relreplident AS identity,
            (SELECT array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum))
             FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
             WHERE i.indrelid = c.oid AND i.indisprimary) AS key
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relpersistence = 'p'
       AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> ALL ($1::text[])
       AND CASE WHEN $2::text IS NULL THEN n.nspname NOT LIKE 'project\\_%' ELSE n.nspname = $2 END
       -- Tables that belong to an extension are the extension's own business
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
                       AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY (n.nspname = 'public') DESC, n.nspname, c.relname`,
    [SYSTEM_SCHEMAS, onlySchema ?? null]
  )
  return rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    rows_estimate: Number(row.rows_estimate),
    problem: tableProblem(row),
  }))
}

/**
 * Being in a pipeline must never make a table refuse changes. Postgres refuses updates and
 * deletes on a published table when it has no way to name the row.
 */
function tableProblem({ key, identity }: Pick<TableRow, 'key' | 'identity'>): string | null {
  if (!key?.length) return 'It has no primary key, so a changed row cannot be found again'
  if (identity === 'n') return 'Its replica identity is set to nothing'
  if (identity === 'i') return 'Its replica identity is an index other than the primary key'
  return null
}

type ColumnRow = { attnum: number; name: string; type: string; type_oid: string }

/** A type that comes with Postgres is the same everywhere. All others travel as text. */
const portableType = (type: string, typeOid: number) =>
  typeOid < 16384 && !/^(reg|"char"|name$|pg_|xid|cid|tid|oidvector|int2vector)/.test(type)
    ? type
    : 'text'

/** The chosen tables with their columns, as the publication sends them. Gone tables are left out. */
export async function readTables(
  client: Pick<Client, 'query'>,
  tables: TableRef[]
): Promise<SourceTable[]> {
  const all = new Map((await tableDetails(client, tables)).map((table) => [tableKey(table), table]))
  return tables.flatMap((table) => all.get(tableKey(table)) ?? [])
}

async function tableDetails(client: Pick<Client, 'query'>, tables: TableRef[]) {
  const { rows } = await client.query<{
    oid: string
    schema: string
    name: string
    key: string[]
    columns: ColumnRow[]
  }>(
    `SELECT c.oid, n.nspname AS schema, c.relname AS name,
            (SELECT json_agg(a.attname ORDER BY array_position(i.indkey::int2[], a.attnum))
             FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
             WHERE i.indrelid = c.oid AND i.indisprimary) AS key,
            (SELECT json_agg(json_build_object('name', a.attname,
                      'type', format_type(a.atttypid, a.atttypmod), 'type_oid', a.atttypid)
                      ORDER BY a.attnum)
             FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
               AND NOT a.attisdropped AND a.attgenerated = '') AS columns
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN unnest($1::text[], $2::text[]) AS wanted(schema, name)
       ON wanted.schema = n.nspname AND wanted.name = c.relname
     WHERE c.relkind IN ('r', 'p')`,
    [tables.map(({ schema }) => schema), tables.map(({ name }) => name)]
  )
  return rows.map(
    ({ oid, schema, name, key, columns }): SourceTable => ({
      oid: Number(oid),
      schema,
      name,
      key: key ?? [],
      columns: columns.map((column) => ({
        name: column.name,
        type: portableType(column.type, Number(column.type_oid)),
      })),
    })
  )
}

// ---------------------------------------------------------------------------
// The publication and the slot
// ---------------------------------------------------------------------------

const tableList = (tables: TableRef[]) =>
  tables
    .map(({ schema, name }) => `${escapeIdentifier(schema)}.${escapeIdentifier(name)}`)
    .join(', ')

/** Makes the publication hold exactly these tables. */
export async function ensurePublication(client: Client, pipelineId: string, tables: TableRef[]) {
  const name = publicationName(pipelineId)
  const { rows } = await client.query<{ schema: string; name: string }>(
    `SELECT n.nspname AS schema, c.relname AS name
     FROM pg_publication p
     LEFT JOIN pg_publication_rel r ON r.prpubid = p.oid
     LEFT JOIN pg_class c ON c.oid = r.prrelid LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE p.pubname = $1`,
    [name]
  )
  if (rows.length === 0) {
    await client.query(
      `CREATE PUBLICATION ${escapeIdentifier(name)} FOR TABLE ${tableList(tables)}
       WITH (publish_via_partition_root = true)`
    )
    return
  }
  const there = rows.filter((row) => row.name !== null).map(tableKey)
  const wanted = tables.map(tableKey)
  if (there.length !== wanted.length || wanted.some((key) => !there.includes(key))) {
    await client.query(`ALTER PUBLICATION ${escapeIdentifier(name)} SET TABLE ${tableList(tables)}`)
  }
}

/** Starts keeping changes from now on. Answers the position that "now" is. */
export async function createSlot(client: Client, pipelineId: string): Promise<bigint> {
  const name = slotName(pipelineId)
  const { rows: used } = await client.query<{ used: number; most: number }>(
    `SELECT count(*)::int AS used, current_setting('max_replication_slots')::int AS most
     FROM pg_replication_slots`
  )
  if (used[0].used >= used[0].most) {
    throw new Error(
      `This database follows changes for ${used[0].most} readers at most (max_replication_slots), and all places are taken. Delete a pipeline, or raise that setting and restart the database`
    )
  }
  await client.query(`SET statement_timeout = '60s'`)
  try {
    const { rows } = await client.query<{ lsn: string }>(
      `SELECT lsn FROM pg_create_logical_replication_slot($1, 'pgoutput')`,
      [name]
    )
    return parseLsn(rows[0].lsn)
  } catch (error) {
    if ((error as { code?: string }).code === '57014') {
      throw new Error(
        'A transaction in the database has been open for a while, and the pipeline can only begin once it ends'
      )
    }
    throw error
  } finally {
    await client.query('SET statement_timeout = 0').catch(() => {})
  }
}

/**
 * Lets the kept changes go. Also for a slot of a database that a restore has replaced:
 * it would hold on to disk space for good.
 */
export async function dropSlot(client: Pick<Client, 'query'>, name: string) {
  await client.query(
    `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots
     WHERE slot_name = $1 AND NOT active`,
    [name]
  )
}

export async function dropPublication(client: Pick<Client, 'query'>, pipelineId: string) {
  await client.query(`DROP PUBLICATION IF EXISTS ${escapeIdentifier(publicationName(pipelineId))}`)
}

/** Throws StreamLostError when the slot cannot give the changes any more. */
export async function checkSlot(client: Client, pipelineId: string) {
  const { rows } = await client.query<{ here: boolean; wal_status: string }>(
    `SELECT database = current_database() AS here, wal_status
     FROM pg_replication_slots WHERE slot_name = $1`,
    [slotName(pipelineId)]
  )
  if (rows.length === 0) {
    throw new StreamLostError(
      'The place this pipeline had reached is not known to the database any more'
    )
  }
  if (!rows[0].here) throw new StreamLostError('The database was restored from a backup')
  if (rows[0].wal_status === 'lost') {
    throw new StreamLostError('The database had to let go of changes that were not sent yet')
  }
}

// ---------------------------------------------------------------------------
// Rows that were there before
// ---------------------------------------------------------------------------

const asText = (columns: SourceColumn[]) =>
  columns.map(({ name }) => `${escapeIdentifier(name)}::text`).join(', ')
const fullName = (table: TableRef) =>
  `${escapeIdentifier(table.schema)}.${escapeIdentifier(table.name)}`

/** Reads a whole table as it is now, in one view of the database, a batch at a time. */
export async function copyTable(
  client: Client,
  table: SourceTable,
  lsn: bigint,
  onBatch: (changes: Change[]) => Promise<void>
) {
  const names = table.columns.map(({ name }) => name)
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await client.query(
      `DECLARE socket_copy NO SCROLL CURSOR FOR SELECT ${asText(table.columns)} FROM ${fullName(table)}`
    )
    let sequence = 0
    while (true) {
      const { rows } = await client.query<(string | null)[]>({
        text: `FETCH ${COPY_ROWS} FROM socket_copy`,
        rowMode: 'array',
      })
      if (rows.length === 0) break
      await onBatch(
        rows.map((values) => ({
          op: 'copy',
          table,
          lsn,
          sequence: sequence++,
          committedAt: null,
          row: Object.fromEntries(names.map((name, i) => [name, values[i]])),
        }))
      )
      if (rows.length < COPY_ROWS) break
    }
  } finally {
    await client.query('ROLLBACK')
  }
}

// ---------------------------------------------------------------------------
// The change stream
// ---------------------------------------------------------------------------

export async function flushedLsn(client: Client): Promise<bigint> {
  const { rows } = await client.query<{ lsn: string }>(
    'SELECT pg_current_wal_flush_lsn()::text AS lsn'
  )
  return parseLsn(rows[0].lsn)
}

/** Turns stream messages into changes. Knows each table from the stream itself. */
export class ChangeReader {
  private tables = new Map<number, { table: SourceTable; signature: string }>()
  private committedAt: Date | null = null
  private lastLsn = BigInt(-1)
  private sequence = 0

  constructor(
    /** Column types and the key, which the stream does not spell out */
    private describe: (relation: RelationMessage) => Promise<SourceTable | null>
  ) {}

  /** The end of the last whole transaction that was read */
  endLsn: bigint | null = null

  async read(lsn: bigint, data: Buffer): Promise<Change[]> {
    const message = parsePgOutput(data)
    switch (message.type) {
      case 'begin':
        this.committedAt = message.committedAt
        return []
      case 'commit':
        this.endLsn = message.endLsn
        return []
      case 'relation': {
        const signature = JSON.stringify(message)
        if (this.tables.get(message.oid)?.signature === signature) return []
        const table = await this.describe(message)
        if (table) this.tables.set(message.oid, { table, signature })
        else this.tables.delete(message.oid)
        return []
      }
      case 'truncate':
        return message.oids.flatMap((oid) => {
          const table = this.tables.get(oid)?.table
          return table ? [{ ...this.place(lsn), op: 'truncate' as const, table }] : []
        })
      case 'insert':
      case 'update':
      case 'delete':
        break
      default:
        return []
    }
    const table = this.tables.get(message.oid)?.table
    if (!table) return []
    const place = this.place(lsn)
    if (message.type === 'delete') {
      const key = keyOf(table, message.key ?? message.oldRow!)
      return [{ ...place, op: 'delete', table, key }]
    }
    const row = toRow(table, message.row)
    if (message.type === 'insert') {
      return [{ ...place, op: 'insert', table, row, key: pickKey(table, row) }]
    }
    // With a full replica identity the old row fills in what the new one left out
    if (message.oldRow) {
      const before = toRow(table, message.oldRow)
      for (const { name } of table.columns)
        if (!(name in row) && name in before) row[name] = before[name]
    }
    const old = message.oldKey ?? message.oldRow
    return [
      { ...place, op: 'update', table, row, key: old ? keyOf(table, old) : pickKey(table, row) },
    ]
  }

  private place(lsn: bigint) {
    this.sequence = lsn === this.lastLsn ? this.sequence + 1 : 0
    this.lastLsn = lsn
    return { lsn, sequence: this.sequence, committedAt: this.committedAt }
  }
}

const isPadded = (type: string) => /^(character(\(\d+\))?|bpchar)$/.test(type)

function toRow(table: SourceTable, tuple: Tuple): Row {
  const row: Row = {}
  table.columns.forEach(({ name, type }, i) => {
    const value = tuple[i]
    if (value === undefined) return
    // The stream fills char(n) up with spaces, which a query leaves out and Postgres ignores
    row[name] = value !== null && isPadded(type) ? value.replace(/ +$/, '') : value
  })
  return row
}

const pickKey = (table: SourceTable, row: Row): Row =>
  Object.fromEntries(table.key.map((column) => [column, row[column] ?? null]))
const keyOf = (table: SourceTable, tuple: Tuple) => pickKey(table, toRow(table, tuple))

/** Reads types and the key for a table the stream describes. */
export async function describeRelation(
  client: Client,
  relation: RelationMessage
): Promise<SourceTable | null> {
  const { rows } = await client.query<{ key: string[] | null; types: string[] }>(
    `SELECT (SELECT json_agg(a.attname ORDER BY array_position(i.indkey::int2[], a.attnum))
             FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
             WHERE i.indrelid = $1::oid AND i.indisprimary) AS key,
            (SELECT json_agg(format_type(t.type, t.modifier) ORDER BY t.place)
             FROM unnest($2::oid[], $3::int[]) WITH ORDINALITY AS t(type, modifier, place)) AS types`,
    [
      relation.oid,
      relation.columns.map(({ typeOid }) => typeOid),
      relation.columns.map(({ typeModifier }) => typeModifier),
    ]
  )
  const names = relation.columns.map(({ name }) => name)
  // The key as the stream marks it, unless whole rows are sent, which marks every column
  const marked = relation.columns.filter(({ isKey }) => isKey).map(({ name }) => name)
  const known = rows[0].key?.every((name) => names.includes(name)) ? rows[0].key : null
  const key = relation.replicaIdentity === 'd' && marked.length > 0 ? inOrder(marked, known) : known
  if (!key?.length) {
    throw new Error(
      `The table ${relation.schema}.${relation.name} has no primary key any more. Give it one, or take it out of this pipeline`
    )
  }
  return {
    oid: relation.oid,
    schema: relation.schema,
    name: relation.name,
    key,
    columns: relation.columns.map(({ name, typeOid }, i) => ({
      name,
      type: portableType(rows[0].types?.[i] ?? 'text', typeOid),
    })),
  }
}

const inOrder = (marked: string[], known: string[] | null) =>
  known && known.length === marked.length && marked.every((name) => known.includes(name))
    ? known
    : marked

/**
 * Reads what is new, in batches. Each batch is complete before the next is read, so a huge
 * transaction does not have to fit in memory. Answers the position up to which everything
 * has been handed over.
 */
export async function readChanges(
  client: Client,
  pipelineId: string,
  upTo: bigint,
  reader: ChangeReader,
  onBatch: (changes: Change[]) => Promise<void>
): Promise<bigint> {
  reader.endLsn = null
  let read = 0
  await client.query('BEGIN')
  try {
    try {
      await client.query(
        `DECLARE socket_changes NO SCROLL CURSOR FOR
         SELECT lsn::text, data FROM pg_logical_slot_peek_binary_changes(
           ${escapeLiteral(slotName(pipelineId))}, ${escapeLiteral(formatLsn(upTo))}, ${CHANGES_PER_READ},
           'proto_version', '1', 'publication_names', ${escapeLiteral(`"${publicationName(pipelineId)}"`)})`
      )
    } catch (error) {
      throw asStreamError(error)
    }
    let batch: Change[] = []
    let bytes = 0
    while (true) {
      let rows: { lsn: string; data: Buffer }[]
      try {
        rows = (await client.query(`FETCH ${FETCH_ROWS} FROM socket_changes`)).rows
      } catch (error) {
        throw asStreamError(error)
      }
      for (const { lsn, data } of rows) {
        batch.push(...(await reader.read(parseLsn(lsn), data)))
        bytes += data.length
      }
      read += rows.length
      const isLast = rows.length < FETCH_ROWS
      if (batch.length > 0 && (isLast || batch.length >= BATCH_CHANGES || bytes >= BATCH_BYTES)) {
        await onBatch(await completeRows(client, batch))
        batch = []
        bytes = 0
      }
      if (isLast) break
    }
  } finally {
    await client.query('ROLLBACK')
  }
  const { endLsn } = reader
  // Cut off by the number of changes: only what was read is done
  if (read >= CHANGES_PER_READ) return endLsn ?? BigInt(0)
  return endLsn !== null && endLsn > upTo ? endLsn : upTo
}

function asStreamError(error: unknown) {
  const { code, message = '' } = error as { code?: string; message?: string }
  if (
    /can no longer get changes|has been invalidated|exceeded the maximum reserved size/i.test(
      message
    )
  ) {
    return new StreamLostError('The database had to let go of changes that were not sent yet')
  }
  // The publication was dropped, or made anew after changes that are still to be read
  if (code === '42704' && /publication/i.test(message)) {
    return new StreamLostError('The publication of this pipeline was removed from the database')
  }
  return error
}

/** Lets go of what the destination has. */
export async function advanceSlot(client: Client, pipelineId: string, lsn: bigint) {
  if (lsn <= BigInt(0)) return
  await client.query(`SELECT pg_replication_slot_advance($1, $2::pg_lsn)`, [
    slotName(pipelineId),
    formatLsn(lsn),
  ])
}

/**
 * Postgres leaves large values out of an update that did not touch them. They are looked
 * up here. A row that is gone by now is dropped where only its last state matters: its
 * delete is further on in the stream.
 */
export async function completeRows(client: Pick<Client, 'query'>, changes: Change[]) {
  const byTable = new Map<number, { table: SourceTable; changes: Change[] }>()
  for (const change of changes) {
    if (!change.row || change.table.columns.every(({ name }) => name in change.row!)) continue
    const entry = byTable.get(change.table.oid) ?? { table: change.table, changes: [] }
    entry.table = change.table
    entry.changes.push(change)
    byTable.set(change.table.oid, entry)
  }
  for (const { table, changes: incomplete } of byTable.values()) {
    const keys = [...new Map(incomplete.map((c) => [keyText(c.row!, table.key), c.row!])).values()]
    // Only what is still a column there: the table may have moved on since the change
    const now = await readTables(client, [table])
    if (now.length === 0) continue
    const columns = now[0].columns.filter(({ name }) => table.columns.some((c) => c.name === name))
    if (!table.key.every((name) => columns.some((column) => column.name === name))) continue
    const types = new Map(columns.map(({ name, type }) => [name, type]))
    const { rows } = await client.query<(string | null)[]>({
      text: `SELECT ${columns.map(({ name }) => `t.${escapeIdentifier(name)}::text`).join(', ')}
             FROM ${fullName(table)} t
             JOIN unnest(${table.key.map((_, i) => `$${i + 1}::text[]`).join(', ')})
               AS k(${table.key.map((_, i) => `k${i}`).join(', ')})
             ON ${table.key.map((name, i) => `t.${escapeIdentifier(name)}${types.get(name) === 'text' ? '::text' : ''} = k.k${i}::${types.get(name)}`).join(' AND ')}`,
      values: table.key.map((name) => keys.map((row) => row[name])),
      rowMode: 'array',
    })
    const found = new Map(
      rows.map((values) => {
        const row = Object.fromEntries(columns.map(({ name }, i) => [name, values[i]]))
        return [keyText(row, table.key), row]
      })
    )
    for (const change of incomplete) {
      const current = found.get(keyText(change.row!, table.key))
      if (!current) continue
      for (const { name } of columns) if (!(name in change.row!)) change.row![name] = current[name]
    }
  }
  return changes
}
