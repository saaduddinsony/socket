// What a data pipeline is. Shared by the dashboard and the server.
//
// A pipeline copies the rows of chosen tables to a destination and then keeps sending
// every change, read from Postgres' own change stream (logical replication).

import { z } from 'zod'

export const PIPELINE_KINDS = ['postgres', 'clickhouse', 'http'] as const
export type PipelineKind = (typeof PIPELINE_KINDS)[number]

export const KIND_NAMES: Record<PipelineKind, string> = {
  postgres: 'Postgres',
  clickhouse: 'ClickHouse',
  http: 'HTTP address',
}

/**
 * How many changes the database keeps for a pipeline that is behind or paused. Postgres
 * itself lets go at 4 GB (max_slot_wal_keep_size in this image), so the most is below that.
 */
export const DISK_LIMITS_MB = [256, 512, 1024, 2048, 3072] as const
export const DEFAULT_DISK_LIMIT_MB = 1024
export const MAX_TABLES = 100

export const tableRefSchema = z.object({
  schema: z.string().min(1).max(63),
  name: z.string().min(1).max(63),
})
export type TableRef = z.infer<typeof tableRefSchema>
export const tableKey = ({ schema, name }: TableRef) => JSON.stringify([schema, name])

const host = z
  .string()
  .trim()
  .min(1, 'Give the address of the destination')
  .max(253)
  .regex(/^[A-Za-z0-9._:-]+$/, 'The host is a name or an address, without https:// or a path')
const port = z.number().int().min(1).max(65535)
const identifier = (what: string) =>
  z.string().trim().min(1, `Give the ${what}`).max(63, `The ${what} is too long`)
const password = z.string().max(4000)

export const postgresConfigSchema = z.object({
  host,
  port: port.default(5432),
  database: identifier('database'),
  user: identifier('user'),
  password: password.optional(),
  /** Schema at the destination that gets the tables */
  schema: identifier('schema'),
  /** verify: encrypted, certificate checked. require: encrypted only. disable: open */
  ssl: z.enum(['verify', 'require', 'disable']).default('require'),
})

export const clickhouseConfigSchema = z.object({
  url: z.string().trim().max(2000),
  database: identifier('database'),
  user: identifier('user'),
  password: password.optional(),
})

export const httpConfigSchema = z.object({
  url: z.string().trim().max(2000),
  /** "Name: value", one per line */
  headers: z.string().max(20_000).optional(),
  /** Signs each request, so that the receiver can tell it came from here */
  signing_secret: z.string().max(500).optional(),
})

export type PostgresConfig = z.infer<typeof postgresConfigSchema>
export type ClickHouseConfig = z.infer<typeof clickhouseConfigSchema>
export type HttpConfig = z.infer<typeof httpConfigSchema>
export type DestinationConfig =
  | ({ kind: 'postgres' } & PostgresConfig)
  | ({ kind: 'clickhouse' } & ClickHouseConfig)
  | ({ kind: 'http' } & HttpConfig)

export const CONFIG_SCHEMAS = {
  postgres: postgresConfigSchema,
  clickhouse: clickhouseConfigSchema,
  http: httpConfigSchema,
} as const

/** The parts of a destination that never leave the server again */
export const SECRET_FIELDS: Record<PipelineKind, string[]> = {
  postgres: ['password'],
  clickhouse: ['password'],
  http: ['headers', 'signing_secret'],
}

export const settingsSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Give the pipeline a name')
    .max(80, 'Keep the name under 80 characters'),
  tables: z
    .array(tableRefSchema)
    .min(1, 'Pick at least one table')
    .max(MAX_TABLES, `A pipeline takes at most ${MAX_TABLES} tables`)
    .refine((tables) => new Set(tables.map(tableKey)).size === tables.length, {
      message: 'A table is in the list twice',
    }),
  copy_existing: z.boolean().default(true),
  max_wal_mb: z
    .number()
    .refine((value) => (DISK_LIMITS_MB as readonly number[]).includes(value), {
      message: 'Pick one of the disk limits in the list',
    })
    .default(DEFAULT_DISK_LIMIT_MB),
})
export type PipelineSettings = z.infer<typeof settingsSchema>

/**
 * starting    connecting, or waiting for the first position in the change stream
 * copying     the rows that were there before
 * running     following changes
 * retrying    something failed; it goes on by itself once that is solved
 * paused      by a person; changes are kept up to the disk limit
 * ended       the changes since the last one sent are gone, so it has to start over
 */
export type PipelineState = 'starting' | 'copying' | 'running' | 'retrying' | 'paused' | 'ended'

export type PipelineTable = TableRef & {
  /** Rows sent of those that were there before; null when that has not begun */
  copied_rows: number | null
  copied: boolean
}

export type Pipeline = {
  id: string
  name: string
  kind: PipelineKind
  /** Without passwords and keys */
  config: Record<string, unknown>
  /** Names of the secret fields that are set */
  secrets: string[]
  tables: PipelineTable[]
  copy_existing: boolean
  max_wal_mb: number
  state: PipelineState
  /** What went wrong, in words for the person who can solve it */
  message: string | null
  changes_sent: number
  last_change_at: string | null
  /** Bytes of changes the database keeps for this pipeline; null when not known */
  waiting_bytes: number | null
  created_at: string
}

export type SourceTableInfo = TableRef & {
  rows_estimate: number
  /** Why this table cannot be in a pipeline; null when it can */
  problem: string | null
}

/** What a destination calls a table: public tables keep their name, others get the schema in front. */
export const destinationTableName = ({ schema, name }: TableRef) =>
  (schema === 'public' ? name : `${schema}_${name}`).slice(0, 63)

/** Two tables that would end up in the same place, or null */
export function sameDestination(tables: TableRef[]): [TableRef, TableRef] | null {
  const seen = new Map<string, TableRef>()
  for (const table of tables) {
    const name = destinationTableName(table)
    const other = seen.get(name)
    if (other) return [other, table]
    seen.set(name, table)
  }
  return null
}

export const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`
}
