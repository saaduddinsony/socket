import { Readable } from 'node:stream'
import type { Connection as CoreConnection } from 'mysql2'
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise'

import { restoreSql } from './pg-tools'
import { prepareProjectRole } from './project-role'
import { assertSelfHosted } from './util'

/**
 * Copies a MySQL or MariaDB database into this project's Postgres.
 *
 * The source is read in one consistent snapshot and written as one Postgres
 * transaction, so a migration that fails for any reason changes nothing.
 */

export type MySqlConfig = {
  host: string
  port?: number
  user: string
  password?: string
  database: string
}

export type MySqlColumn = {
  name: string
  /** `DATA_TYPE` of information_schema, such as `int` */
  dataType: string
  /** `COLUMN_TYPE` of information_schema, such as `int(10) unsigned` */
  columnType: string
  nullable: boolean
  default: string | null
  extra: string
  precision: number | null
  scale: number | null
  length: number | null
  datetimePrecision: number | null
}

export type MySqlIndex = {
  name: string
  unique: boolean
  type: string
  columns: { name: string | null; prefix: number | null }[]
}

export type MySqlForeignKey = {
  name: string
  columns: string[]
  referencedSchema: string
  referencedTable: string
  referencedColumns: string[]
  onUpdate: string
  onDelete: string
}

export type MySqlTable = {
  name: string
  estimatedRows: number
  columns: MySqlColumn[]
  indexes: MySqlIndex[]
  foreignKeys: MySqlForeignKey[]
}

type Kind = 'boolean' | 'bit' | 'bytea' | 'timestamptz' | 'temporal' | 'text' | 'plain'
type MappedType = { type: string; kind: Kind }

export class MySqlMigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MySqlMigrationError'
  }
}

const SPATIAL_TYPES = [
  'geometry',
  'point',
  'linestring',
  'polygon',
  'multipoint',
  'multilinestring',
  'multipolygon',
  'geomcollection',
  'geometrycollection',
]
const RESERVED_SCHEMAS =
  /^(pg_.*|information_schema|auth|storage|realtime|vault|extensions|graphql|graphql_public|supabase_functions|net|cron|pgsodium|_socket_metadata|_realtime|_analytics)$/
const ZERO_DATE = /^0000-00-00/
const FK_RULES = ['CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT', 'NO ACTION']

export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`
// Postgres reads a backslash in a plain string as itself
export const quoteLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`
const quoteMySqlIdent = (name: string) => `\`${name.replace(/`/g, '``')}\``

/** Postgres cuts names at 63 bytes, which would make two long names collide. */
export function shortName(name: string): string {
  if (Buffer.byteLength(name) <= 63) return name
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  let cut = name
  while (Buffer.byteLength(cut) > 54) cut = cut.slice(0, -1)
  return `${cut}_${hash.toString(16).padStart(8, '0')}`
}

export function assertTargetSchema(schema: string) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema) || RESERVED_SCHEMAS.test(schema)) {
    throw new MySqlMigrationError(
      `"${schema}" cannot be used as the target schema. Use public, or a new name made of lowercase letters, digits and underscores.`
    )
  }
}

/** The values of an `enum(...)` or `set(...)` column type */
export function parseEnumValues(columnType: string): string[] {
  const list = columnType.slice(columnType.indexOf('(') + 1, columnType.lastIndexOf(')'))
  return Array.from(list.matchAll(/'((?:[^']|'')*)'/g), (match) => match[1].replace(/''/g, "'"))
}

export function mapColumnType(column: MySqlColumn): MappedType | undefined {
  const unsigned = /\bunsigned\b/.test(column.columnType)
  const autoIncrement = /\bauto_increment\b/.test(column.extra)
  const plain = (type: string): MappedType => ({ type, kind: 'plain' })
  const fraction = column.datetimePrecision ? `(${column.datetimePrecision})` : ''

  switch (column.dataType) {
    case 'tinyint':
      if (/^tinyint\(1\)/.test(column.columnType) && !autoIncrement) {
        return { type: 'boolean', kind: 'boolean' }
      }
      return plain('smallint')
    case 'smallint':
      return plain(unsigned ? 'integer' : 'smallint')
    case 'mediumint':
      return plain('integer')
    case 'int':
    case 'integer':
      return plain(unsigned ? 'bigint' : 'integer')
    case 'bigint':
      // An identity column cannot be numeric, and no counter gets past bigint
      return plain(unsigned && !autoIncrement ? 'numeric(20,0)' : 'bigint')
    case 'decimal':
    case 'numeric':
      return plain(`numeric(${column.precision ?? 10},${column.scale ?? 0})`)
    case 'float':
      return plain('real')
    case 'double':
    case 'real':
      return plain('double precision')
    case 'bit':
      return /^bit\(1\)/.test(column.columnType)
        ? { type: 'boolean', kind: 'bit' }
        : { type: 'bigint', kind: 'bit' }
    case 'year':
      return plain('smallint')
    case 'date':
      return { type: 'date', kind: 'temporal' }
    case 'datetime':
      return { type: `timestamp${fraction}`, kind: 'temporal' }
    case 'timestamp':
      return { type: `timestamptz${fraction}`, kind: 'timestamptz' }
    case 'time':
      // MySQL times run from -838 to 838 hours, more than a Postgres time holds
      return plain('interval')
    case 'char':
      return { type: `char(${column.length ?? 1})`, kind: 'text' }
    case 'varchar':
      return { type: `varchar(${column.length ?? 255})`, kind: 'text' }
    case 'tinytext':
    case 'text':
    case 'mediumtext':
    case 'longtext':
    case 'enum':
    case 'set':
      return { type: 'text', kind: 'text' }
    case 'json':
      return { type: 'jsonb', kind: 'text' }
    case 'binary':
    case 'varbinary':
    case 'tinyblob':
    case 'blob':
    case 'mediumblob':
    case 'longblob':
      return { type: 'bytea', kind: 'bytea' }
    default:
      return undefined
  }
}

/** `undefined` means that the default cannot be carried over. */
export function mapDefault(column: MySqlColumn, mapped: MappedType): string | null | undefined {
  let value = column.default
  if (value === null || /\bauto_increment\b/.test(column.extra)) return null
  // MariaDB writes NULL and quotes strings, MySQL does neither
  if (value === 'NULL') return null
  const quoted = /^'(.*)'$/s.exec(value)
  if (quoted) value = quoted[1].replace(/''/g, "'")

  if (/^current_timestamp(\(\d*\))?$/i.test(value) || /^now\(\)$/i.test(value)) {
    return mapped.kind === 'temporal' || mapped.kind === 'timestamptz' ? 'now()' : undefined
  }
  // Any other expression, which MySQL 8 marks in this way
  if (/\bDEFAULT_GENERATED\b/i.test(column.extra)) return undefined

  switch (mapped.kind) {
    case 'boolean':
      return value === '0' ? 'false' : 'true'
    case 'bit': {
      const bits = /^b'([01]+)'$/.exec(value)
      if (!bits) return undefined
      const number = parseInt(bits[1], 2)
      return mapped.type === 'boolean' ? String(number !== 0) : String(number)
    }
    case 'bytea':
      return undefined
    case 'temporal':
    case 'timestamptz':
      return ZERO_DATE.test(value) ? undefined : quoteLiteral(value)
    case 'text':
      return quoteLiteral(value)
    default:
      if (mapped.type === 'interval') return quoteLiteral(value)
      return /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value) ? value : undefined
  }
}

export type MigrationPlan = {
  /** Statements that run before the rows are copied */
  before: string[]
  /** Statements that run after the rows are copied */
  after: string[]
  tables: { table: MySqlTable; select: string; copy: string; kinds: Kind[] }[]
  /** What the migration leaves out or changes, in words for the person */
  notes: string[]
}

/** Works out every statement of a migration. Reads and writes nothing. */
export function planMigration(
  tables: MySqlTable[],
  sourceDatabase: string,
  targetSchema: string,
  /** `table.column` of the columns that hold MySQL's "no date", 0000-00-00 */
  zeroDates: ReadonlySet<string> = new Set()
): MigrationPlan {
  assertTargetSchema(targetSchema)

  const schema = quoteIdent(targetSchema)
  const plan: MigrationPlan = { before: [], after: [], tables: [], notes: [] }
  const unsupported: string[] = []
  const lostDefaults: string[] = []
  const skippedIndexes: string[] = []
  const skippedKeys: string[] = []
  const emptiedDates: string[] = []
  let onUpdate = 0

  if (targetSchema !== 'public') plan.before.push(`CREATE SCHEMA IF NOT EXISTS ${schema};`)

  for (const table of tables) {
    const name = `${schema}.${quoteIdent(table.name)}`
    const definitions: string[] = []
    const kinds: Kind[] = []

    for (const column of table.columns) {
      const mapped = mapColumnType(column)
      if (!mapped) {
        unsupported.push(`${table.name}.${column.name} (${column.dataType})`)
        continue
      }
      kinds.push(mapped.kind)

      let definition = `${quoteIdent(column.name)} ${mapped.type}`
      if (/\bauto_increment\b/.test(column.extra)) definition += ' GENERATED BY DEFAULT AS IDENTITY'

      const columnDefault = mapDefault(column, mapped)
      if (columnDefault === undefined) lostDefaults.push(`${table.name}.${column.name}`)
      else if (columnDefault !== null) definition += ` DEFAULT ${columnDefault}`

      // 0000-00-00 becomes empty, which a column that must be filled would refuse
      const hadZeroDate =
        zeroDates.has(`${table.name}.${column.name}`) || ZERO_DATE.test(column.default ?? '')
      const isDate = mapped.kind === 'temporal' || mapped.kind === 'timestamptz'
      if (isDate && hadZeroDate) emptiedDates.push(`${table.name}.${column.name}`)
      else if (!column.nullable) definition += ' NOT NULL'
      if (column.dataType === 'enum') {
        const values = parseEnumValues(column.columnType).map(quoteLiteral).join(', ')
        definition += ` CHECK (${quoteIdent(column.name)} IN (${values}))`
      }
      if (/on update current_timestamp/i.test(column.extra)) onUpdate += 1
      definitions.push(definition)
    }

    const primary = table.indexes.find((index) => index.name === 'PRIMARY')
    if (primary) {
      const columns = primary.columns.map((column) => quoteIdent(column.name!)).join(', ')
      definitions.push(`PRIMARY KEY (${columns})`)
    }

    plan.before.push(`CREATE TABLE ${name} (\n  ${definitions.join(',\n  ')}\n);`)

    const columnList = table.columns.map((column) => quoteIdent(column.name)).join(', ')
    plan.tables.push({
      table,
      kinds,
      select: `SELECT ${table.columns.map((column) => quoteMySqlIdent(column.name)).join(', ')} FROM ${quoteMySqlIdent(table.name)}`,
      copy: `COPY ${name} (${columnList}) FROM stdin;`,
    })

    for (const column of table.columns) {
      if (!/\bauto_increment\b/.test(column.extra)) continue
      plan.after.push(
        `SELECT setval(pg_get_serial_sequence(${quoteLiteral(name)}, ${quoteLiteral(column.name)}), max(${quoteIdent(column.name)})) FROM ${name} HAVING max(${quoteIdent(column.name)}) IS NOT NULL;`
      )
    }

    for (const index of table.indexes) {
      if (index.name === 'PRIMARY') continue
      if (index.type !== 'BTREE' || index.columns.some((column) => column.name === null)) {
        skippedIndexes.push(`${table.name}.${index.name}`)
        continue
      }
      const columns = index.columns.map((column) =>
        column.prefix
          ? `left(${quoteIdent(column.name!)}, ${column.prefix})`
          : quoteIdent(column.name!)
      )
      plan.after.push(
        `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdent(shortName(`${table.name}_${index.name}`))} ON ${name} (${columns.join(', ')});`
      )
    }
  }

  // Foreign keys come last, when every table and its unique index exists
  for (const table of tables) {
    for (const key of table.foreignKeys) {
      if (
        key.referencedSchema !== sourceDatabase ||
        !tables.some((other) => other.name === key.referencedTable)
      ) {
        skippedKeys.push(`${table.name}.${key.name}`)
        continue
      }
      const rule = (value: string) => (FK_RULES.includes(value) ? value : 'NO ACTION')
      plan.after.push(
        `ALTER TABLE ${schema}.${quoteIdent(table.name)} ADD CONSTRAINT ${quoteIdent(shortName(`${table.name}_${key.name}`))} FOREIGN KEY (${key.columns.map(quoteIdent).join(', ')}) REFERENCES ${schema}.${quoteIdent(key.referencedTable)} (${key.referencedColumns.map(quoteIdent).join(', ')}) ON UPDATE ${rule(key.onUpdate)} ON DELETE ${rule(key.onDelete)};`
      )
    }
  }

  // Without this the Data API would serve every migrated row to anyone
  for (const table of tables) {
    plan.after.push(`ALTER TABLE ${schema}.${quoteIdent(table.name)} ENABLE ROW LEVEL SECURITY;`)
  }

  if (unsupported.length > 0) {
    throw new MySqlMigrationError(
      `Socket cannot convert these columns yet: ${unsupported.join(', ')}. Nothing was copied.`
    )
  }

  const list = (items: string[]) =>
    items.length > 5
      ? `${items.slice(0, 5).join(', ')} and ${items.length - 5} more`
      : items.join(', ')
  if (tables.length > 0) {
    plan.notes.push(
      'Row level security is turned on for every copied table, so the Data API serves no rows until you add policies.'
    )
  }
  if (emptiedDates.length > 0) {
    plan.notes.push(
      `Postgres has no date 0000-00-00. Such dates are copied as empty, and these columns may be empty now: ${list(emptiedDates)}.`
    )
  }
  if (lostDefaults.length > 0) {
    plan.notes.push(`These defaults have no Postgres form and are left out: ${list(lostDefaults)}.`)
  }
  if (onUpdate > 0) {
    plan.notes.push(
      `${onUpdate} column${onUpdate === 1 ? '' : 's'} with ON UPDATE CURRENT_TIMESTAMP will not update by ${onUpdate === 1 ? 'itself' : 'themselves'} any more. Add a trigger if you rely on it.`
    )
  }
  if (skippedIndexes.length > 0) {
    plan.notes.push(
      `Full-text, spatial and expression indexes are left out: ${list(skippedIndexes)}.`
    )
  }
  if (skippedKeys.length > 0) {
    plan.notes.push(`Foreign keys to another database are left out: ${list(skippedKeys)}.`)
  }

  return plan
}

/** One value in the text format of `COPY` */
export function formatCopyValue(value: unknown, kind: Kind): string {
  if (value === null || value === undefined) return '\\N'

  switch (kind) {
    case 'boolean':
      return Number(value) !== 0 ? 't' : 'f'
    case 'bit': {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'latin1')
      return BigInt(`0x${bytes.toString('hex') || '0'}`).toString()
    }
    case 'bytea': {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
      return `\\\\x${bytes.toString('hex')}`
    }
    case 'temporal':
      // MySQL's "no date" has no Postgres form
      return ZERO_DATE.test(String(value)) ? '\\N' : String(value)
    case 'timestamptz':
      return ZERO_DATE.test(String(value)) ? '\\N' : `${value}+00`
    default: {
      // The driver parses the JSON columns of MariaDB, which are text there
      const text = Buffer.isBuffer(value)
        ? value.toString('utf8')
        : typeof value === 'object'
          ? JSON.stringify(value)
          : String(value)
      return (
        text
          // Postgres text cannot hold a zero byte
          .replace(/\0/g, '')
          .replace(/\\/g, '\\\\')
          .replace(/\n/g, '\\n')
          .replace(/\r/g, '\\r')
          .replace(/\t/g, '\\t')
      )
    }
  }
}

export function describeConnectionError(error: unknown, config: MySqlConfig): Error {
  const { code, message } = error as { code?: string; message?: string }
  const where = `${config.host}:${config.port || 3306}`
  switch (code) {
    case 'ECONNREFUSED':
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENOTFOUND':
      return new MySqlMigrationError(
        `Cannot reach MySQL at ${where}. Check the host and port, and that the server accepts connections from this server.`
      )
    case 'ER_ACCESS_DENIED_ERROR':
    case 'ER_DBACCESS_DENIED_ERROR':
      return new MySqlMigrationError(
        `MySQL at ${where} refused this user or password, or the user may not read "${config.database}".`
      )
    case 'ER_BAD_DB_ERROR':
      return new MySqlMigrationError(`There is no database "${config.database}" at ${where}.`)
    default:
      return error instanceof Error ? error : new Error(message || 'MySQL connection failed')
  }
}

export async function connectMySql(config: MySqlConfig): Promise<Connection> {
  assertSelfHosted()

  const connect = (ssl: boolean) =>
    mysql.createConnection({
      host: config.host,
      port: config.port || 3306,
      user: config.user,
      password: config.password,
      database: config.database,
      charset: 'utf8mb4',
      connectTimeout: 10_000,
      // Text, so that no date, large number or decimal is changed on the way
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      typeCast: (field, next) => (field.type === 'JSON' ? field.string('utf8') : next()),
      // Shared hosting rarely has a certificate that can be checked. Encryption
      // without that check still keeps the password and the data off the wire.
      ...(ssl ? { ssl: { rejectUnauthorized: false } } : {}),
    })

  try {
    const connection = await connect(true).catch((error) => {
      if (error?.code !== 'HANDSHAKE_NO_SSL_SUPPORT') throw error
      return connect(false)
    })
    await connection.query("SET time_zone = '+00:00'")
    return connection
  } catch (error) {
    throw describeConnectionError(error, config)
  }
}

export async function readMySqlSchema(
  connection: Connection,
  database: string
): Promise<{ version: string; tables: MySqlTable[]; views: number; routines: number }> {
  const rows = async (sql: string) => (await connection.query<RowDataPacket[]>(sql, [database]))[0]

  const [[{ version }]] = await connection.query<RowDataPacket[]>('SELECT version() AS version')
  const tableRows = await rows(
    `SELECT TABLE_NAME AS name, TABLE_ROWS AS estimatedRows, TABLE_TYPE AS type
     FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`
  )
  const columnRows = await rows(
    `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, DATA_TYPE AS dataType,
            COLUMN_TYPE AS columnType, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS columnDefault,
            EXTRA AS extra, NUMERIC_PRECISION AS numericPrecision, NUMERIC_SCALE AS scale,
            CHARACTER_MAXIMUM_LENGTH AS length, DATETIME_PRECISION AS datetimePrecision
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`
  )
  const indexRows = await rows(
    `SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, NON_UNIQUE AS nonUnique,
            INDEX_TYPE AS type, COLUMN_NAME AS columnName, SUB_PART AS prefix
     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ?
     ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`
  )
  const keyRows = await rows(
    `SELECT k.TABLE_NAME AS tableName, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS columnName,
            k.REFERENCED_TABLE_SCHEMA AS referencedSchema, k.REFERENCED_TABLE_NAME AS referencedTable,
            k.REFERENCED_COLUMN_NAME AS referencedColumn, r.UPDATE_RULE AS onUpdate,
            r.DELETE_RULE AS onDelete
     FROM information_schema.KEY_COLUMN_USAGE k
     JOIN information_schema.REFERENTIAL_CONSTRAINTS r
       ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      AND r.TABLE_NAME = k.TABLE_NAME
     WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
     ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`
  )
  const [[{ routines }]] = await connection.query<RowDataPacket[]>(
    'SELECT count(*) AS routines FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?',
    [database]
  )

  const tables = tableRows
    .filter((row) => row.type === 'BASE TABLE')
    .map((row): MySqlTable => {
      const indexes: MySqlIndex[] = []
      for (const index of indexRows.filter((index) => index.tableName === row.name)) {
        let entry = indexes.find((other) => other.name === index.name)
        if (!entry) {
          entry = {
            name: index.name,
            unique: Number(index.nonUnique) === 0,
            type: index.type,
            columns: [],
          }
          indexes.push(entry)
        }
        entry.columns.push({
          name: index.columnName,
          prefix: index.prefix === null ? null : Number(index.prefix),
        })
      }

      const foreignKeys: MySqlForeignKey[] = []
      for (const key of keyRows.filter((key) => key.tableName === row.name)) {
        let entry = foreignKeys.find((other) => other.name === key.name)
        if (!entry) {
          entry = {
            name: key.name,
            columns: [],
            referencedSchema: key.referencedSchema,
            referencedTable: key.referencedTable,
            referencedColumns: [],
            onUpdate: key.onUpdate,
            onDelete: key.onDelete,
          }
          foreignKeys.push(entry)
        }
        entry.columns.push(key.columnName)
        entry.referencedColumns.push(key.referencedColumn)
      }

      const toNumber = (value: unknown) => (value === null ? null : Number(value))
      return {
        name: row.name,
        estimatedRows: Number(row.estimatedRows ?? 0),
        columns: columnRows
          .filter((column) => column.tableName === row.name)
          .map((column) => ({
            name: column.name,
            dataType: String(column.dataType).toLowerCase(),
            columnType: String(column.columnType).toLowerCase(),
            nullable: column.nullable === 'YES',
            default: column.columnDefault,
            extra: String(column.extra ?? ''),
            precision: toNumber(column.numericPrecision),
            scale: toNumber(column.scale),
            length: toNumber(column.length),
            datetimePrecision: toNumber(column.datetimePrecision),
          })),
        indexes,
        foreignKeys,
      }
    })

  return {
    version: String(version),
    tables,
    views: tableRows.filter((row) => row.type === 'VIEW').length,
    routines: Number(routines),
  }
}

/** The date columns that must be filled in MySQL and hold 0000-00-00 all the same */
async function findZeroDates(connection: Connection, tables: MySqlTable[]): Promise<Set<string>> {
  const found = new Set<string>()
  for (const table of tables) {
    const columns = table.columns.filter(
      (column) => !column.nullable && ['date', 'datetime', 'timestamp'].includes(column.dataType)
    )
    if (columns.length === 0) continue
    const checks = columns.map(
      (column) => `MAX(CAST(${quoteMySqlIdent(column.name)} AS CHAR) LIKE '0000-00-00%')`
    )
    const [[row]] = await connection.query<RowDataPacket[]>({
      sql: `SELECT ${checks.join(', ')} FROM ${quoteMySqlIdent(table.name)}`,
      rowsAsArray: true,
    })
    columns.forEach((column, index) => {
      if (Number((row as unknown as unknown[])[index]) === 1)
        found.add(`${table.name}.${column.name}`)
    })
  }
  return found
}

const CHUNK_SIZE = 64 * 1024

/** The whole migration as the SQL that `psql` runs, read from MySQL as it goes. */
async function* generateSql(
  connection: Connection,
  plan: MigrationPlan,
  counts: Map<string, number>
): AsyncGenerator<string> {
  yield plan.before.join('\n') + '\n'

  for (const { table, select, copy, kinds } of plan.tables) {
    yield `${copy}\n`
    // Rows are streamed by the connection underneath the promise API, which the
    // types of the promise API leave out
    const { connection: core } = connection as unknown as { connection: CoreConnection }
    const stream = core.query({ sql: select, rowsAsArray: true }).stream()

    let chunk = ''
    let count = 0
    for await (const row of stream as AsyncIterable<unknown[]>) {
      chunk += row.map((value, index) => formatCopyValue(value, kinds[index])).join('\t') + '\n'
      count += 1
      if (chunk.length >= CHUNK_SIZE) {
        yield chunk
        chunk = ''
      }
    }
    counts.set(table.name, count)
    yield `${chunk}\\.\n`
  }

  yield plan.after.join('\n') + '\n'
}

export type MySqlMigrationResult = {
  tables: number
  rows: number
  notes: string[]
}

export async function inspectMySql(config: MySqlConfig, targetSchema = 'public') {
  const connection = await connectMySql(config)
  try {
    const source = await readMySqlSchema(connection, config.database)
    const plan = planMigration(source.tables, config.database, targetSchema)
    return { ...source, notes: [...plan.notes, ...describeLeftOut(source)] }
  } finally {
    connection.destroy()
  }
}

function describeLeftOut({ views, routines }: { views: number; routines: number }): string[] {
  const parts = [
    ...(views > 0 ? [`${views} view${views === 1 ? '' : 's'}`] : []),
    ...(routines > 0
      ? [
          `${routines} stored procedure${routines === 1 ? '' : 's'} or function${routines === 1 ? '' : 's'}`,
        ]
      : []),
  ]
  return [
    `${parts.length > 0 ? `${parts.join(' and ')}, and any triggers,` : 'Triggers'} are not copied, because MySQL code does not run in Postgres.`,
  ]
}

export async function migrateMySql(
  config: MySqlConfig,
  targetSchema = 'public'
): Promise<MySqlMigrationResult> {
  const connection = await connectMySql(config)
  try {
    // Every table is read as it was at this moment, whatever is written meanwhile
    await connection.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT')

    const source = await readMySqlSchema(connection, config.database)
    const zeroDates = await findZeroDates(connection, source.tables)
    const plan = planMigration(source.tables, config.database, targetSchema, zeroDates)
    const counts = new Map<string, number>()

    await prepareProjectRole()
    await restoreSql(
      Readable.from(generateSql(connection, plan, counts), { objectMode: false }),
      undefined,
      { asOwner: true }
    )

    return {
      tables: source.tables.length,
      rows: Array.from(counts.values()).reduce((sum, count) => sum + count, 0),
      notes: [...plan.notes, ...describeLeftOut(source)],
    }
  } finally {
    connection.destroy()
  }
}
