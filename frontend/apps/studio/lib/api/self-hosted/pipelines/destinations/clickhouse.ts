import { toMirrors, type Change, type Row, type SourceTable } from '../changes'
import { parseWebAddress, patiently, post } from '../web'
import { DestinationError, ownerMark, type Destination } from './types'
import { destinationTableName, type ClickHouseConfig } from '@/lib/pipelines/pipelines'

/** Newest version of a row wins, and a deleted row is a version too */
const VERSION = '_socket_version'
const DELETED = '_socket_deleted'

export type RunSql = (sql: string, body?: string) => Promise<string>

const id = (name: string) => `\`${name.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``
export const literal = (text: string) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

/** The ClickHouse type for a Postgres one. What has no good match is kept as text. */
export function clickhouseType(type: string): string {
  const base = type.replace(/\(.*?\)/, '').trim()
  switch (base) {
    case 'smallint':
      return 'Int16'
    case 'integer':
      return 'Int32'
    case 'bigint':
      return 'Int64'
    case 'real':
      return 'Float32'
    case 'double precision':
      return 'Float64'
    case 'boolean':
      return 'Bool'
    case 'uuid':
      return 'UUID'
    case 'date':
      return 'Date32'
    case 'timestamp without time zone':
      return 'DateTime64(6)'
    case 'timestamp with time zone':
      return "DateTime64(6, 'UTC')"
    case 'numeric': {
      const match = /^numeric\((\d+),(\d+)\)$/.exec(type)
      if (match && Number(match[1]) <= 76 && Number(match[2]) <= Number(match[1])) {
        return `Decimal(${match[1]}, ${match[2]})`
      }
      return 'String'
    }
    default:
      return 'String'
  }
}

function clickhouseValue(type: string, value: string | null): unknown {
  if (value === null) return null
  const target = clickhouseType(type)
  if (target === 'Bool') return value === 't' || value === 'true'
  // ClickHouse has no "infinity" for dates, and no "NaN" for exact numbers
  if (/^(Date|DateTime)/.test(target) && /infinity| BC$/i.test(value)) return null
  if (target.startsWith('Decimal') && /[a-z]/i.test(value)) return null
  if (target.startsWith('DateTime64') && type.includes('with time zone')) {
    return value.replace(/([+-]\d{2})$/, '$1:00')
  }
  return value
}

export class ClickHouseDestination implements Destination {
  private ready = new Map<string, string>()

  constructor(
    private run: RunSql,
    private pipelineId: string,
    private database: string
  ) {}

  private address(table: SourceTable, suffix = '') {
    return `${id(this.database)}.${id(destinationTableName(table) + suffix)}`
  }

  private columnType(table: SourceTable, name: string, type: string) {
    const target = clickhouseType(type)
    return table.key.includes(name) ? target : `Nullable(${target})`
  }

  async prepare(table: SourceTable) {
    const name = destinationTableName(table)
    const wanted = JSON.stringify([table.columns, table.key])
    if (this.ready.get(name) === wanted) return

    const found = await this.run(
      `SELECT comment FROM system.tables WHERE database = ${literal(this.database)} AND name = ${literal(name)} FORMAT JSONEachRow`
    )
    if (!found.trim()) {
      const columns = table.columns.map(
        (column) => `${id(column.name)} ${this.columnType(table, column.name, column.type)}`
      )
      await this.run(
        `CREATE TABLE ${this.address(table)} (${columns.join(', ')}, ${VERSION} UInt64, ${DELETED} UInt8)
         ENGINE = ReplacingMergeTree(${VERSION}, ${DELETED})
         ORDER BY (${table.key.map(id).join(', ')})
         COMMENT ${literal(ownerMark(this.pipelineId))}`
      )
      await this.makeView(table)
    } else if (JSON.parse(found.split('\n')[0]).comment !== ownerMark(this.pipelineId)) {
      throw new DestinationError(
        `The destination already has a table ${this.database}.${name} that this pipeline did not make. Pick another database, or rename that table`
      )
    } else {
      await this.matchColumns(table, name)
    }
    this.ready.set(name, wanted)
  }

  private async matchColumns(table: SourceTable, name: string) {
    const answer = await this.run(
      `SELECT name, type FROM system.columns WHERE database = ${literal(this.database)} AND table = ${literal(name)} FORMAT JSONEachRow`
    )
    const there = new Map<string, string>(
      answer
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .map((row) => [row.name, row.type])
    )
    const changes = table.columns.flatMap(({ name: column, type }) => {
      const target = this.columnType(table, column, type)
      if (!there.has(column)) return [`ADD COLUMN ${id(column)} ${target}`]
      if (there.get(column) !== target) return [`MODIFY COLUMN ${id(column)} ${target}`]
      return []
    })
    if (changes.length > 0) {
      await this.run(`ALTER TABLE ${this.address(table)} ${changes.join(', ')}`)
    }
    // Also when nothing changed: a stop between the two would leave the old view
    await this.makeView(table)
  }

  /** `<table>_current`: one line per row as it is now, without the deleted ones */
  private makeView(table: SourceTable) {
    const columns = table.columns.map(({ name }) => id(name)).join(', ')
    return this.run(
      `CREATE OR REPLACE VIEW ${this.address(table, '_current')} AS
       SELECT ${columns} FROM ${this.address(table)} FINAL WHERE ${DELETED} = 0`
    )
  }

  async reset(table: SourceTable) {
    await this.prepare(table)
    await this.run(`TRUNCATE TABLE ${this.address(table)}`)
  }

  async write(changes: Change[]) {
    for (const { table, truncate, deletes, upserts } of toMirrors(changes)) {
      await this.prepare(table)
      if (truncate) await this.run(`TRUNCATE TABLE ${this.address(table)}`)
      const lines = [
        ...deletes.map(({ key, lsn }) => this.line(table, key, lsn, 1)),
        ...upserts.map(({ row, lsn }) => this.line(table, row, lsn, 0)),
      ]
      if (lines.length > 0) {
        await this.run(`INSERT INTO ${this.address(table)} FORMAT JSONEachRow`, lines.join('\n'))
      }
    }
  }

  private line(table: SourceTable, row: Row, lsn: bigint, deleted: 0 | 1) {
    const values: Record<string, unknown> = {}
    for (const { name, type } of table.columns) {
      if (row[name] !== undefined) values[name] = clickhouseValue(type, row[name])
    }
    // Written as text: the number does not fit a JavaScript one
    return JSON.stringify({ ...values, [VERSION]: String(lsn), [DELETED]: deleted })
  }

  async close() {}
}

/** ClickHouse answers 500 to a mistake in the SQL too, and that does not pass */
const isPassing = (status: number) => [429, 502, 503, 504].includes(status)

export function clickhouseRunner(
  config: ClickHouseConfig,
  { signal, once = false }: { signal?: AbortSignal; once?: boolean } = {}
): RunSql {
  const url = parseWebAddress(config.url)
  return async (sql, body) => {
    const target = new URL(url)
    // Dates with an offset, and an answer only once the write is done
    target.searchParams.set('date_time_input_format', 'best_effort')
    target.searchParams.set('wait_end_of_query', '1')
    if (body !== undefined) target.searchParams.set('query', sql)
    const send = () =>
      post(
        target,
        body ?? sql,
        {
          'Content-Type': 'text/plain; charset=utf-8',
          // Not the X-ClickHouse-Key header: that one cannot carry every password
          Authorization: `Basic ${Buffer.from(`${config.user}:${config.password ?? ''}`).toString('base64')}`,
        },
        { signal, timeout: 120_000 }
      )
    const answer = await (once ? send() : patiently(send, isPassing, signal))
    if (answer.status !== 200) {
      throw new DestinationError(
        `ClickHouse answered ${answer.status}: ${answer.body.split('\n')[0].slice(0, 500) || 'no reason given'}`
      )
    }
    return answer.body
  }
}

/** Older ones cannot drop a deleted row */
export async function checkVersion(run: RunSql) {
  const [major, minor] = (await run('SELECT version()')).trim().split('.').map(Number)
  if (major < 23 || (major === 23 && minor < 2)) {
    throw new DestinationError('Pipelines need ClickHouse 23.2 or newer')
  }
}

export async function openClickHouse(
  pipelineId: string,
  config: ClickHouseConfig,
  signal?: AbortSignal
): Promise<Destination> {
  const run = clickhouseRunner(config, { signal })
  await checkVersion(run)
  return new ClickHouseDestination(run, pipelineId, config.database)
}
