// The Data API's settings: which schemas it serves, the extra search path, the row limit.
//
// PostgREST reads its settings from the `authenticator` role of the database it serves, and
// those win over the values docker-compose.yml starts it with. Studio saves a change there
// and tells PostgREST to read it again, so it takes effect at once, without a restart, and
// stays in the database through every redeploy. The saved value is also kept in
// _socket_metadata.project_settings and put back when the role lost it, which happens when
// a database is restored into a new server.

import { currentStack } from './project-stack'
import { getProjectSetting, setProjectSetting, SettingsError } from './project-settings'
import { executeQuery } from './query'

export type PostgrestSettings = {
  /** Schemas the Data API serves, in order. The first is the default one. */
  schemas: string[]
  extraSearchPath: string[]
  /** The most rows one request returns. 0: no limit. */
  maxRows: number
}

const ROLE = 'authenticator'
const MAX_ROWS_LIMIT = 1_000_000
// PostgREST splits its lists at commas, and the names go into SQL text
const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/

/** `a, b ,c` as a list without empty or repeated entries. */
export function parseSchemaList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : String(value ?? '').split(',')
  const seen = new Set<string>()
  for (const item of items) {
    const name = String(item).trim()
    if (name) seen.add(name)
  }
  return [...seen]
}

/** What PostgREST runs with when the database holds no setting for it. */
export function basePostgrestSettings(): PostgrestSettings {
  const stack = currentStack()
  const schemas =
    stack.kind === 'default'
      ? parseSchemaList(process.env.PGRST_DB_SCHEMAS || 'public,storage')
      : // What the project helper starts a project's Data API with
        ['public', 'storage', 'graphql_public']
  const maxRows = stack.kind === 'default' ? Number(process.env.PGRST_DB_MAX_ROWS) : 0
  return {
    schemas,
    extraSearchPath: ['public'],
    maxRows: Number.isInteger(maxRows) && maxRows > 0 ? maxRows : 0,
  }
}

/** Reads the `pgrst.*` entries of a role's settings (`name=value` texts). */
export function settingsFromRoleConfig(
  roleConfig: string[] | null | undefined,
  base: PostgrestSettings
): PostgrestSettings {
  const values = new Map<string, string>()
  for (const entry of roleConfig ?? []) {
    const at = entry.indexOf('=')
    if (at > 0 && entry.startsWith('pgrst.')) values.set(entry.slice(0, at), entry.slice(at + 1))
  }
  const schemas = parseSchemaList(values.get('pgrst.db_schemas'))
  const maxRows = Number(values.get('pgrst.db_max_rows'))
  return {
    schemas: schemas.length ? schemas : base.schemas,
    extraSearchPath: values.has('pgrst.db_extra_search_path')
      ? parseSchemaList(values.get('pgrst.db_extra_search_path'))
      : base.extraSearchPath,
    maxRows: values.has('pgrst.db_max_rows') && Number.isInteger(maxRows) ? maxRows : base.maxRows,
  }
}

async function readRole(): Promise<{ config: string[]; schemas: string[] }> {
  const { data, error } = await executeQuery<{ config: string[] | null; schemas: string[] }>({
    query: `
      SELECT
        (SELECT rolconfig FROM pg_roles WHERE rolname = '${ROLE}') AS config,
        (SELECT array_agg(nspname::text) FROM pg_namespace) AS schemas
    `,
  })
  if (error) throw error
  return { config: data?.[0]?.config ?? [], schemas: data?.[0]?.schemas ?? [] }
}

/** The settings the Data API of the current project runs with. */
export async function getPostgrestSettings(): Promise<PostgrestSettings> {
  const { config } = await readRole()
  return settingsFromRoleConfig(config, basePostgrestSettings())
}

export function validatePostgrestSettings(
  input: { schemas?: unknown; extraSearchPath?: unknown; maxRows?: unknown },
  current: PostgrestSettings,
  existingSchemas: string[]
): PostgrestSettings {
  const known = new Set(existingSchemas)
  const checkList = (label: string, value: unknown, fallback: string[]) => {
    if (value === undefined) return fallback
    const names = parseSchemaList(value)
    for (const name of names) {
      if (!SCHEMA_NAME.test(name)) {
        throw new SettingsError(
          `"${name}" cannot be used as ${label}: only letters, digits, "_", "-" and "$" are possible here`
        )
      }
      // The Data API stops answering altogether when one of its schemas is missing
      if (!known.has(name)) {
        throw new SettingsError(`The schema "${name}" does not exist in this database`)
      }
    }
    return names
  }

  const schemas = checkList('an exposed schema', input.schemas, current.schemas)
  if (schemas.length === 0) {
    throw new SettingsError(
      'Keep at least one schema exposed. The Data API serves "public" when the list is empty, so an empty list would not close it.'
    )
  }
  const extraSearchPath = checkList(
    'an extra search path',
    input.extraSearchPath,
    current.extraSearchPath
  )

  let maxRows = current.maxRows
  if (input.maxRows !== undefined && input.maxRows !== null) {
    maxRows = Number(input.maxRows)
    if (!Number.isInteger(maxRows) || maxRows < 0 || maxRows > MAX_ROWS_LIMIT) {
      throw new SettingsError(
        `The row limit is a whole number from 0 (no limit) to ${MAX_ROWS_LIMIT.toLocaleString('en-US')}`
      )
    }
  }
  return { schemas, extraSearchPath, maxRows }
}

const literal = (text: string) => `'${text.replace(/'/g, "''")}'`

/** The SQL that makes PostgREST run with these settings from now on. */
export function postgrestSettingsSql(settings: PostgrestSettings): string {
  return [
    `ALTER ROLE ${ROLE} SET pgrst.db_schemas = ${literal(settings.schemas.join(', '))};`,
    `ALTER ROLE ${ROLE} SET pgrst.db_extra_search_path = ${literal(settings.extraSearchPath.join(', '))};`,
    settings.maxRows > 0
      ? `ALTER ROLE ${ROLE} SET pgrst.db_max_rows = ${literal(String(settings.maxRows))};`
      : `ALTER ROLE ${ROLE} RESET pgrst.db_max_rows;`,
    `NOTIFY pgrst, 'reload config';`,
    `NOTIFY pgrst, 'reload schema';`,
  ].join('\n')
}

const same = (a: PostgrestSettings, b: PostgrestSettings) =>
  a.schemas.join(',') === b.schemas.join(',') &&
  a.extraSearchPath.join(',') === b.extraSearchPath.join(',') &&
  a.maxRows === b.maxRows

/** Saves a change for the current project and makes the Data API use it. */
export async function updatePostgrestSettings(input: {
  schemas?: unknown
  extraSearchPath?: unknown
  maxRows?: unknown
}): Promise<PostgrestSettings> {
  const { config, schemas } = await readRole()
  const current = settingsFromRoleConfig(config, basePostgrestSettings())
  const next = validatePostgrestSettings(input, current, schemas)

  const { error } = await executeQuery({ query: postgrestSettingsSql(next) })
  if (error) throw error
  await setProjectSetting(currentStack().ref, 'postgrest', next)
  return next
}

/**
 * Puts the saved settings of the current project back when its database lost them. A schema
 * that no longer exists is left out, because the Data API would stop answering with it.
 * @returns true when something was put back
 */
export async function restorePostgrestSettings(): Promise<boolean> {
  const saved = await getProjectSetting<PostgrestSettings>(currentStack().ref, 'postgrest')
  if (!saved || !Array.isArray(saved.schemas)) return false

  const { config, schemas } = await readRole()
  const known = new Set(schemas)
  const wanted: PostgrestSettings = {
    schemas: saved.schemas.filter((name) => known.has(name)),
    extraSearchPath: (saved.extraSearchPath ?? []).filter((name) => known.has(name)),
    maxRows: Number.isInteger(saved.maxRows) ? saved.maxRows : 0,
  }
  if (wanted.schemas.length === 0) return false
  if (same(settingsFromRoleConfig(config, basePostgrestSettings()), wanted)) return false

  const { error } = await executeQuery({ query: postgrestSettingsSql(wanted) })
  if (error) throw error
  return true
}
