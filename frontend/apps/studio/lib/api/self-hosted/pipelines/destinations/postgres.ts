import { Client, escapeIdentifier, escapeLiteral } from 'pg'

import { resolveAllowed } from '../addresses'
import { toMirrors, type Change, type Row, type SourceTable } from '../changes'
import { DestinationError, ownerMark, type Destination } from './types'
import { destinationTableName, type PostgresConfig } from '@/lib/pipelines/pipelines'

const CHUNK = 1000

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[] }>

/** Everything the destination does, over any function that runs a query. */
export class PostgresDestination implements Destination {
  private columnsReady = new Map<string, string>()

  constructor(
    private query: Query,
    private pipelineId: string,
    private schema: string,
    private end: () => Promise<void> = async () => {}
  ) {}

  private address(table: SourceTable) {
    return `${escapeIdentifier(this.schema)}.${escapeIdentifier(destinationTableName(table))}`
  }

  async prepare(table: SourceTable) {
    const name = destinationTableName(table)
    const wanted = JSON.stringify([table.columns, table.key])
    if (this.columnsReady.get(name) === wanted) return

    const existing = await this.query(
      `SELECT obj_description(c.oid, 'pg_class') AS mark
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [this.schema, name]
    )
    if (existing.rows.length === 0) {
      await this.query(`CREATE SCHEMA IF NOT EXISTS ${escapeIdentifier(this.schema)}`)
      const columns = table.columns.map(
        (column) => `${escapeIdentifier(column.name)} ${column.type}`
      )
      const key = table.key.map(escapeIdentifier).join(', ')
      // Created and marked in one go: a table without the mark is never ours
      await this.query(
        `CREATE TABLE ${this.address(table)} (${[...columns, `PRIMARY KEY (${key})`].join(', ')});
         COMMENT ON TABLE ${this.address(table)} IS ${escapeLiteral(ownerMark(this.pipelineId))}`
      )
    } else if (existing.rows[0].mark !== ownerMark(this.pipelineId)) {
      throw new DestinationError(
        `The destination already has a table ${this.schema}.${name} that this pipeline did not make. Pick another schema, or rename that table`
      )
    } else {
      await this.matchColumns(table, name)
    }
    this.columnsReady.set(name, wanted)
  }

  /** Adds columns that are new at the source and follows a changed type. Drops nothing. */
  private async matchColumns(table: SourceTable, name: string) {
    const { rows } = await this.query(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a
       WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
      [`${escapeIdentifier(this.schema)}.${escapeIdentifier(name)}`]
    )
    const there = new Map<string, string>(rows.map((row) => [row.name, row.type]))
    const changes = table.columns.flatMap(({ name: column, type }) => {
      const id = escapeIdentifier(column)
      if (!there.has(column)) return [`ADD COLUMN ${id} ${type}`]
      if (there.get(column) !== type) {
        return [`ALTER COLUMN ${id} TYPE ${type} USING ${id}::text::${type}`]
      }
      return []
    })
    if (changes.length > 0) {
      await this.query(`ALTER TABLE ${this.address(table)} ${changes.join(', ')}`)
    }
  }

  async reset(table: SourceTable) {
    await this.prepare(table)
    await this.query(`TRUNCATE ${this.address(table)}`)
  }

  async write(changes: Change[]) {
    const mirrors = toMirrors(changes)
    for (const { table } of mirrors) await this.prepare(table)
    await this.query('BEGIN')
    try {
      for (const { table, truncate, deletes, upserts } of mirrors) {
        if (truncate) await this.query(`TRUNCATE ${this.address(table)}`)
        for (let i = 0; i < deletes.length; i += CHUNK) {
          await this.delete(
            table,
            deletes.slice(i, i + CHUNK).map(({ key }) => key)
          )
        }
        for (let i = 0; i < upserts.length; i += CHUNK) {
          await this.upsert(
            table,
            upserts.slice(i, i + CHUNK).map(({ row }) => row)
          )
        }
      }
      await this.query('COMMIT')
    } catch (error) {
      await this.query('ROLLBACK').catch(() => {})
      throw error
    }
  }

  private async delete(table: SourceTable, keys: Row[]) {
    const { list, values } = rowsAsArrays(table, table.key, keys)
    const match = table.key.map((_, i) => `t.${escapeIdentifier(table.key[i])} = x.v${i}`)
    await this.query(
      `DELETE FROM ${this.address(table)} t USING (${list}) x WHERE ${match.join(' AND ')}`,
      values
    )
  }

  private async upsert(table: SourceTable, rows: Row[]) {
    const columns = table.columns.map(({ name }) => name)
    const { list, values } = rowsAsArrays(table, columns, rows)
    const names = columns.map(escapeIdentifier)
    const others = names.filter((_, i) => !table.key.includes(columns[i]))
    const conflict =
      others.length > 0
        ? `DO UPDATE SET ${others.map((name) => `${name} = excluded.${name}`).join(', ')}`
        : 'DO NOTHING'
    await this.query(
      `INSERT INTO ${this.address(table)} (${names.join(', ')}) ${list}
       ON CONFLICT (${table.key.map(escapeIdentifier).join(', ')}) ${conflict}`,
      values
    )
  }

  close() {
    return this.end()
  }
}

/** One array per column, so that a thousand rows are one query with a handful of values */
function rowsAsArrays(table: SourceTable, columns: string[], rows: Row[]) {
  const typeOf = new Map(table.columns.map(({ name, type }) => [name, type]))
  const casts = columns.map((column, i) => `u.v${i}::${typeOf.get(column)} AS v${i}`)
  const arrays = columns.map((_, i) => `$${i + 1}::text[]`)
  const names = columns.map((_, i) => `v${i}`)
  return {
    list: `SELECT ${casts.join(', ')} FROM unnest(${arrays.join(', ')}) AS u(${names.join(', ')})`,
    values: columns.map((column) => rows.map((row) => row[column] ?? null)),
  }
}

export async function connectPostgres(config: PostgresConfig, signal?: AbortSignal) {
  const address = await resolveAllowed(config.host)
  const client = new Client({
    host: address,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password ?? '',
    application_name: 'socket-pipeline',
    connectionTimeoutMillis: 15_000,
    query_timeout: 120_000,
    keepAlive: true,
    ssl:
      config.ssl === 'disable'
        ? false
        : { rejectUnauthorized: config.ssl === 'verify', servername: serverName(config.host) },
  })
  // Without a listener, a connection that breaks between two queries ends the process
  client.on('error', () => {})
  signal?.addEventListener('abort', () => void client.end().catch(() => {}), { once: true })
  try {
    await client.connect()
    // Values travel as the source wrote them, so both sides must write them the same way
    await client.query(
      `SET datestyle = 'ISO, YMD'; SET intervalstyle = 'postgres'; SET timezone = 'UTC';
       SET client_encoding = 'UTF8'; SET lock_timeout = '30s'`
    )
  } catch (error) {
    await client.end().catch(() => {})
    throw error
  }
  return client
}

/** An address has no name to check a certificate against */
const serverName = (host: string) => (/^[\d.]+$|:/.test(host) ? undefined : host)

export async function openPostgres(
  pipelineId: string,
  config: PostgresConfig,
  signal?: AbortSignal
): Promise<Destination> {
  const client = await connectPostgres(config, signal)
  return new PostgresDestination(
    (text, values) => client.query(text, values) as any,
    pipelineId,
    config.schema,
    () => client.end().catch(() => {})
  )
}
