import type { PipelineConfigInput } from '@/data/pipelines/pipelines-query'
import {
  CONFIG_SCHEMAS,
  DEFAULT_DISK_LIMIT_MB,
  SECRET_FIELDS,
  settingsSchema,
  tableKey,
  type Pipeline,
  type PipelineKind,
  type PipelineSettings,
  type PipelineState,
  type TableRef,
} from '@/lib/pipelines/pipelines'

export const STATES: Record<
  PipelineState,
  { label: string; badge: 'default' | 'success' | 'warning' | 'destructive' }
> = {
  starting: { label: 'Starting', badge: 'default' },
  copying: { label: 'Copying rows', badge: 'default' },
  running: { label: 'Running', badge: 'success' },
  retrying: { label: 'Trying again', badge: 'warning' },
  paused: { label: 'Paused', badge: 'default' },
  ended: { label: 'Stopped', badge: 'destructive' },
}

/** Where a pipeline sends to, in one line and without anything secret */
export function placeOf({ kind, config }: Pick<Pipeline, 'kind' | 'config'>): string {
  if (kind === 'postgres') return `${config.host}:${config.port}/${config.database}`
  try {
    const url = new URL(String(config.url))
    return kind === 'clickhouse' ? `${url.host}/${config.database}` : `${url.host}${url.pathname}`
  } catch {
    return String(config.url ?? '')
  }
}

/** Everything the form holds. Texts, as typed; checked when it is sent. */
export type PipelineDraft = {
  name: string
  kind: PipelineKind
  fields: Record<string, string>
  tables: TableRef[]
  copyExisting: boolean
  diskLimitMb: number
}

const NEW_FIELDS: Record<PipelineKind, Record<string, string>> = {
  postgres: { host: '', port: '5432', database: '', user: '', schema: 'public', ssl: 'require' },
  clickhouse: { url: '', database: 'default', user: 'default' },
  http: { url: '' },
}

export const newDraft = (kind: PipelineKind = 'postgres'): PipelineDraft => ({
  name: '',
  kind,
  fields: { ...NEW_FIELDS[kind] },
  tables: [],
  copyExisting: true,
  diskLimitMb: DEFAULT_DISK_LIMIT_MB,
})

export const draftOf = (pipeline: Pipeline): PipelineDraft => ({
  name: pipeline.name,
  kind: pipeline.kind,
  fields: Object.fromEntries(
    Object.entries(pipeline.config).map(([name, value]) => [name, String(value ?? '')])
  ),
  tables: pipeline.tables.map(({ schema, name }) => ({ schema, name })),
  copyExisting: pipeline.copy_existing,
  diskLimitMb: pipeline.max_wal_mb,
})

/** A secret that was not touched is left out: the server keeps the one it has. */
export function configFrom({ kind, fields }: PipelineDraft): PipelineConfigInput {
  const { port, ...rest } = fields
  return kind === 'postgres' ? { ...rest, port: Number(port) } : rest
}

type Checked<T> = { ok: true; value: T } | { ok: false; message: string }

const messageOf = (issues: { message: string; path: PropertyKey[] }[]) => {
  const [{ message, path }] = issues
  return path[0] === 'port' ? 'The port is a number from 1 to 65535' : message
}

export function checkConfig(draft: PipelineDraft): Checked<PipelineConfigInput> {
  const config = configFrom(draft)
  if (draft.kind !== 'postgres' && !/^https?:\/\/\S+$/i.test(draft.fields.url.trim())) {
    return { ok: false, message: 'Give an address that starts with https:// or http://' }
  }
  const parsed = CONFIG_SCHEMAS[draft.kind].safeParse(config)
  return parsed.success
    ? { ok: true, value: config }
    : { ok: false, message: messageOf(parsed.error.issues) }
}

export function checkSettings(draft: PipelineDraft): Checked<PipelineSettings> {
  const parsed = settingsSchema.safeParse({
    name: draft.name,
    tables: draft.tables,
    copy_existing: draft.copyExisting,
    max_wal_mb: draft.diskLimitMb,
  })
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, message: messageOf(parsed.error.issues) }
}

/** Whether the connection itself was changed, so that an edit does not test it for nothing */
export function isConnectionChanged(draft: PipelineDraft, pipeline: Pipeline): boolean {
  const before = draftOf(pipeline).fields
  return Object.keys(draft.fields).some((name) =>
    SECRET_FIELDS[draft.kind].includes(name)
      ? draft.fields[name] !== undefined
      : draft.fields[name] !== before[name]
  )
}

export function toggleTables(chosen: TableRef[], tables: TableRef[], on: boolean): TableRef[] {
  const keys = new Set(tables.map(tableKey))
  const others = chosen.filter((table) => !keys.has(tableKey(table)))
  return on ? [...others, ...tables.map(({ schema, name }) => ({ schema, name }))] : others
}
