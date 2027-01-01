// The project bundle: a project written down as a folder of text files, so that it can
// live in git and move from one Socket install to another.
//
//   socket.toml              what the bundle is and where it came from
//   schema/tables.json       tables, columns and keys, described without a database dialect
//   schema/postgres.sql      the same schema as Postgres wrote it, with everything else in it
//   schema/postgres-only.json  what only a Postgres install can run
//   policies/policies.json   who may read and write which rows
//   storage/buckets.json     file buckets
//   auth/settings.json       how people can sign in, as the Auth service tells every app
//   auth/config.json         sign-in settings, without secrets
//   realtime/tables.json     tables that announce their changes
//   functions/functions.json server functions, whose files lie in functions/<name>/
//   functions/secrets.json   the names of the secrets they can read, never the values
//   seed/<schema>.<table>.ndjson  rows, one JSON object a line
//
// A bundle never holds a key, a password or a secret.
//
// Everything in this file is pure: text in, text out. Reading a database into a bundle is
// bundle-export.ts, and writing one into a database is bundle-import.ts.

import { DEFAULT_RIGHTS_OFF, restoreDefaultRights, snapshotDefaultRights } from '../default-rights'
import { BUNDLE_FORMAT } from './version'
import type { MayHoldKey } from './webhook-keys'

export type BundleFiles = Record<string, string>

/** How a bundle travels through the admin API */
export type BundleEnvelope = { format: number; files: BundleFiles; may_hold_keys?: MayHoldKey[] }

export type NeutralType =
  | 'text'
  | 'integer'
  | 'bigint'
  | 'decimal'
  | 'float'
  | 'boolean'
  | 'uuid'
  | 'json'
  | 'date'
  | 'time'
  | 'datetime'
  | 'bytes'
  | 'enum'
  | 'other'

export type BundleColumn = {
  name: string
  /** The type every edition understands. `other` means only the source database has it. */
  type: NeutralType
  /** The type as the source database names it */
  native_type: string
  nullable: boolean
  /** The default as the source database wrote it */
  default: string | null
  identity: 'always' | 'by default' | null
  /** A computed column: its value is never written */
  generated: boolean
  /** False when another database engine has no such column type */
  portable: boolean
}

export type BundleForeignKey = {
  name: string
  columns: string[]
  references: { schema: string; table: string; columns: string[] }
  on_delete: string
  on_update: string
}

export type BundleTable = {
  schema: string
  name: string
  columns: BundleColumn[]
  primary_key: string[]
  foreign_keys: BundleForeignKey[]
  unique: { name: string; columns: string[] }[]
  checks: { name: string; expression: string }[]
  indexes: { name: string; definition: string }[]
  row_security: boolean
  /** The table whose rows these are, when this is a part of it */
  part_of?: string
}

export type BundleSchema = {
  schemas: string[]
  enums: { schema: string; name: string; values: string[] }[]
  tables: BundleTable[]
}

export type PolicyAction = 'select' | 'insert' | 'update' | 'delete' | 'all'

/** Which rows a rule covers: all of them, none, or those whose column holds the caller's user id */
export type RuleRows = 'all' | 'none' | { own: string }

/** A policy in plain terms, which every edition can enforce */
export type PolicyRule = {
  who: string[]
  action: PolicyAction
  rows: RuleRows
  /** For writes: which new rows are accepted. Left out when it is the same as `rows`. */
  accepts?: RuleRows
}

export type BundlePolicy = {
  schema: string
  table: string
  name: string
  action: PolicyAction
  roles: string[]
  permissive: boolean
  /** The condition as Postgres wrote it, or null */
  using: string | null
  check: string | null
  /** The same policy as a rule, when it is simple enough to be one */
  rule: PolicyRule | null
  /** True when the policy is SQL that only Postgres can run */
  postgres_only: boolean
}

export type BundleBucket = {
  id: string
  name: string
  public: boolean
  file_size_limit: number | null
  allowed_mime_types: string[] | null
}

/** What only a Postgres install can run. Another engine stores it and exports it again unchanged. */
export type PostgresOnly = {
  extensions?: { name: string; schema: string; version?: string }[]
  functions?: { schema: string; name: string; arguments: string; language: string }[]
  triggers?: { schema: string; table: string; name: string }[]
  views?: { schema: string; name: string; materialized: boolean }[]
  columns?: { schema: string; table: string; column: string; native_type: string }[]
  policies?: { schema: string; table: string; name: string }[]
}

export type BundleManifest = {
  format: number
  project: { name: string; ref: string }
  source: {
    edition: string
    version: string
    engine: string
    engine_version: string
    exported_at: string
  }
  contents: {
    schemas: string[]
    tables: number
    policies: number
    functions: number
    buckets: number
    server_functions: number
    /** Functions this install keeps and does not hand on */
    server_functions_left_out: string[]
    seed: boolean
    seed_skipped: string[]
    /** Their headers or addresses are in schema/postgres.sql */
    webhooks_that_may_hold_keys: string[]
  }
}

export class BundleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BundleError'
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const NEUTRAL_TYPES: [RegExp, NeutralType][] = [
  [/^(text|character varying(\(\d+\))?|character(\(\d+\))?|citext|name)$/, 'text'],
  [/^(smallint|integer)$/, 'integer'],
  [/^bigint$/, 'bigint'],
  [/^numeric(\(\d+(,\d+)?\))?$/, 'decimal'],
  [/^(real|double precision)$/, 'float'],
  [/^boolean$/, 'boolean'],
  [/^uuid$/, 'uuid'],
  [/^jsonb?$/, 'json'],
  [/^date$/, 'date'],
  [/^time(\(\d\))? with(out)? time zone$/, 'time'],
  [/^timestamp(\(\d\))? with(out)? time zone$/, 'datetime'],
  [/^bytea$/, 'bytes'],
]

/** The neutral type for a Postgres type as `format_type` prints it */
export function neutralType(nativeType: string, isEnum = false): NeutralType {
  if (isEnum) return 'enum'
  const type = nativeType.trim().toLowerCase()
  for (const [pattern, neutral] of NEUTRAL_TYPES) {
    if (pattern.test(type)) return neutral
  }
  return 'other'
}

const POSTGRES_TYPES: Record<Exclude<NeutralType, 'enum' | 'other'>, string> = {
  text: 'text',
  integer: 'integer',
  bigint: 'bigint',
  decimal: 'numeric',
  float: 'double precision',
  boolean: 'boolean',
  uuid: 'uuid',
  json: 'jsonb',
  date: 'date',
  time: 'time',
  datetime: 'timestamp with time zone',
  bytes: 'bytea',
}

// ---------------------------------------------------------------------------
// SQL text
// ---------------------------------------------------------------------------

export const quoteIdent = (name: string) => `"${String(name).replace(/"/g, '""')}"`
/** A text in SQL. With a backslash in it, it says how it is to be read, so that no setting of a database changes what it means */
export const quoteLiteral = (value: string) => {
  const text = String(value).replace(/'/g, "''")
  return text.includes('\\') ? ` E'${text.replace(/\\/g, '\\\\')}'` : `'${text}'`
}
export const qualified = (schema: string, name: string) => `${quoteIdent(schema)}.${quoteIdent(name)}`

/** A dollar quote whose tag does not occur in the text it wraps */
export function dollarQuote(text: string, seed = 'socket'): string {
  let tag = seed
  let counter = 0
  while (text.includes(`$${tag}$`)) tag = `${seed}${++counter}`
  return `$${tag}$${text}$${tag}$`
}

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

const strip = (expression: string) => {
  let text = expression.trim()
  // Postgres wraps conditions in brackets, sometimes twice
  while (text.startsWith('(') && text.endsWith(')') && bracketsMatch(text)) {
    text = text.slice(1, -1).trim()
  }
  return text
}

function bracketsMatch(text: string) {
  let depth = 0
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '(') depth++
    else if (text[index] === ')') depth--
    // The first bracket closes before the end: the outer pair is not one pair
    if (depth === 0 && index < text.length - 1) return false
  }
  return depth === 0
}

const CALLER = String.raw`(?:\(\s*select\s+)?auth\.uid\(\)(?:\s+as\s+uid\s*\))?`
const COLUMN = String.raw`"?([a-z_][a-z0-9_]*)"?`
const OWN_LEFT = new RegExp(`^${COLUMN}\\s*=\\s*${CALLER}$`, 'i')
const OWN_RIGHT = new RegExp(`^${CALLER}\\s*=\\s*${COLUMN}$`, 'i')

/** Reads a condition as a rule, or returns null when it is more than a rule can say */
export function rowsOfExpression(expression: string | null): RuleRows | null {
  if (expression === null) return null
  const text = strip(expression)
  if (/^true$/i.test(text)) return 'all'
  if (/^false$/i.test(text)) return 'none'
  const own = OWN_LEFT.exec(text) ?? OWN_RIGHT.exec(text)
  if (own) return { own: own[1] }
  return null
}

export function expressionOfRows(rows: RuleRows): string {
  if (rows === 'all') return 'true'
  if (rows === 'none') return 'false'
  return `(${quoteIdent(rows.own)} = auth.uid())`
}

const sameRows = (a: RuleRows, b: RuleRows) => JSON.stringify(a) === JSON.stringify(b)

/** The rule a policy amounts to, or null when it needs SQL to say */
export function ruleOfPolicy(
  policy: Pick<BundlePolicy, 'action' | 'roles' | 'permissive' | 'using' | 'check'>
): PolicyRule | null {
  // A restrictive policy narrows other policies, which a rule on its own cannot express
  if (!policy.permissive) return null

  const using = rowsOfExpression(policy.using)
  const check = rowsOfExpression(policy.check)
  if (policy.using !== null && using === null) return null
  if (policy.check !== null && check === null) return null

  const who = policy.roles.length === 0 ? ['public'] : [...policy.roles].sort()

  if (policy.action === 'insert') {
    if (check === null) return null
    return { who, action: 'insert', rows: check }
  }
  if (using === null) return null
  // Without its own condition for new rows, Postgres applies the one for existing rows
  const accepts = check ?? using
  const writes = policy.action === 'update' || policy.action === 'all'
  return {
    who,
    action: policy.action,
    rows: using,
    ...(writes && !sameRows(accepts, using) ? { accepts } : {}),
  }
}

/** The SQL conditions of a rule: what `using` and `with check` hold */
export function conditionsOfRule(rule: PolicyRule): { using: string | null; check: string | null } {
  if (rule.action === 'insert') return { using: null, check: expressionOfRows(rule.rows) }
  const writes = rule.action === 'update' || rule.action === 'all'
  return {
    using: expressionOfRows(rule.rows),
    check: writes ? expressionOfRows(rule.accepts ?? rule.rows) : null,
  }
}

const ROLE = /^[a-z_][a-z0-9_]*$/i

/** `create policy` for one policy of a bundle. A rule wins over SQL only when there is no SQL. */
export function policySql(policy: BundlePolicy): string {
  const hasSql = policy.using !== null || policy.check !== null
  if (!hasSql && !policy.rule) {
    throw new BundleError(
      `Policy ${policy.name} on ${policy.schema}.${policy.table} has neither a rule nor a condition`
    )
  }
  const conditions = hasSql
    ? { using: policy.using, check: policy.check }
    : conditionsOfRule(policy.rule!)
  const action = (policy.rule && !hasSql ? policy.rule.action : policy.action).toLowerCase()
  if (!['select', 'insert', 'update', 'delete', 'all'].includes(action)) {
    throw new BundleError(`Policy ${policy.name} has an unknown action: ${action}`)
  }
  const roles = (policy.rule && !hasSql ? policy.rule.who : policy.roles).filter(Boolean)
  for (const role of roles) {
    if (!ROLE.test(role)) throw new BundleError(`Policy ${policy.name} names an invalid role: ${role}`)
  }
  const to = roles.length === 0 || roles.includes('public') ? 'public' : roles.map(quoteIdent).join(', ')
  const table = qualified(policy.schema, policy.table)

  return [
    `drop policy if exists ${quoteIdent(policy.name)} on ${table};`,
    `create policy ${quoteIdent(policy.name)} on ${table}`,
    `  as ${policy.permissive === false ? 'restrictive' : 'permissive'} for ${action} to ${to}`,
    ...(conditions.using !== null ? [`  using (${conditions.using})`] : []),
    ...(conditions.check !== null ? [`  with check (${conditions.check})`] : []),
    ';',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Tables from the neutral description
// ---------------------------------------------------------------------------

function columnType(column: BundleColumn, fromPostgres: boolean): string {
  // A bundle that came from Postgres names the exact type. Anything else names the neutral one.
  if (fromPostgres && column.native_type) return column.native_type
  if (column.type === 'enum' || column.type === 'other') {
    if (!column.native_type) {
      throw new BundleError(`Column ${column.name} has a type this database cannot create`)
    }
    return column.native_type
  }
  return POSTGRES_TYPES[column.type]
}

const ACTIONS = new Set(['no action', 'restrict', 'cascade', 'set null', 'set default'])
const keyAction = (value: string | undefined) => {
  const action = (value ?? 'no action').toLowerCase()
  if (!ACTIONS.has(action)) throw new BundleError(`Unknown foreign key action: ${value}`)
  return action
}

/**
 * Postgres SQL for the tables of a bundle that has no `schema/postgres.sql`: one written by
 * hand, or one that came from an install on another database engine.
 */
export function tablesSql(schema: BundleSchema, { fromPostgres }: { fromPostgres: boolean }): string {
  const sql: string[] = []
  for (const name of schema.schemas) sql.push(`create schema if not exists ${quoteIdent(name)};`)
  // How a table was split cannot be said here, so it comes as one
  const tables = schema.tables.filter((table) => !table.part_of)

  for (const type of schema.enums) {
    sql.push(
      `create type ${qualified(type.schema, type.name)} as enum (${type.values.map(quoteLiteral).join(', ')});`
    )
  }

  for (const table of tables) {
    const lines = table.columns.map((column) => {
      const parts = [quoteIdent(column.name), columnType(column, fromPostgres)]
      if (column.generated && column.default) {
        parts.push(`generated always as (${column.default}) stored`)
      } else {
        if (column.identity) parts.push(`generated ${column.identity} as identity`)
        else if (column.default !== null && fromPostgres) parts.push(`default ${column.default}`)
      }
      if (!column.nullable) parts.push('not null')
      return `  ${parts.join(' ')}`
    })
    if (table.primary_key.length > 0) {
      lines.push(`  primary key (${table.primary_key.map(quoteIdent).join(', ')})`)
    }
    for (const unique of table.unique) {
      lines.push(
        `  constraint ${quoteIdent(unique.name)} unique (${unique.columns.map(quoteIdent).join(', ')})`
      )
    }
    // A check is an expression in the source's dialect, so only a Postgres bundle carries it over
    if (fromPostgres) {
      for (const check of table.checks) {
        lines.push(`  constraint ${quoteIdent(check.name)} ${check.expression}`)
      }
    }
    sql.push(`create table ${qualified(table.schema, table.name)} (\n${lines.join(',\n')}\n);`)
    if (table.row_security) {
      sql.push(`alter table ${qualified(table.schema, table.name)} enable row level security;`)
    }
  }

  // Keys between tables come last, when every table they point at exists
  for (const table of tables) {
    for (const key of table.foreign_keys) {
      sql.push(
        `alter table ${qualified(table.schema, table.name)} add constraint ${quoteIdent(key.name)} ` +
          `foreign key (${key.columns.map(quoteIdent).join(', ')}) ` +
          `references ${qualified(key.references.schema, key.references.table)} ` +
          `(${key.references.columns.map(quoteIdent).join(', ')}) ` +
          `on delete ${keyAction(key.on_delete)} on update ${keyAction(key.on_update)};`
      )
    }
    if (fromPostgres) {
      for (const index of table.indexes) sql.push(`${index.definition.replace(/;\s*$/, '')};`)
    }
  }
  return sql.join('\n')
}

const PRIVILEGES: Record<PolicyAction, string> = {
  select: 'select',
  insert: 'insert',
  update: 'update',
  delete: 'delete',
  all: 'select, insert, update, delete',
}

/**
 * Grants for a bundle without `schema/postgres.sql`. A role gets exactly what a policy names
 * for it, so a table with no policy stays closed to everyone but the service key.
 */
export function grantsSql(schema: BundleSchema, policies: BundlePolicy[]): string {
  const sql: string[] = []
  for (const name of schema.schemas) {
    sql.push(`grant usage on schema ${quoteIdent(name)} to anon, authenticated, service_role;`)
  }
  const tables = schema.tables.filter((table) => !table.part_of)
  for (const table of tables) {
    const name = qualified(table.schema, table.name)
    sql.push(`revoke all on ${name} from anon, authenticated;`)
    sql.push(`grant all on ${name} to service_role;`)
  }
  for (const policy of policies) {
    if (!tables.some((t) => t.schema === policy.schema && t.name === policy.table)) continue
    const roles = policy.rule?.who ?? policy.roles
    const everyone = roles.length === 0 || roles.includes('public')
    const to = everyone
      ? ['anon', 'authenticated']
      : roles.filter((role) => role === 'anon' || role === 'authenticated')
    if (to.length === 0) continue
    const action = policy.rule?.action ?? policy.action
    sql.push(
      `grant ${PRIVILEGES[action]} on ${qualified(policy.schema, policy.table)} to ${to.join(', ')};`
    )
  }
  return sql.join('\n')
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export const seedPath = (schema: string, table: string) => `seed/${schema}.${table}.ndjson`

/** One `insert` for the rows of a seed file. Computed columns are left to the database. */
export function seedSql(table: BundleTable, ndjson: string): string {
  const rows = ndjson
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (rows.length === 0) return ''
  for (const [index, row] of rows.entries()) {
    try {
      const parsed = JSON.parse(row)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    } catch {
      throw new BundleError(
        `${seedPath(table.schema, table.name)}, line ${index + 1}: not a JSON object`
      )
    }
  }
  const name = qualified(table.schema, table.name)
  const columns = table.columns.filter((column) => !column.generated).map((c) => quoteIdent(c.name))
  const list = columns.join(', ')
  const sql = [
    `insert into ${name} (${list}) overriding system value`,
    `  select ${list} from jsonb_populate_recordset(null::${name}, ${dollarQuote(`[${rows.join(',')}]`, 'seed')}::jsonb);`,
  ]
  // A row that brings its own id leaves the counter behind it
  for (const statement of syncSequencesSql(table)) sql.push(`${statement};`)
  return sql.join('\n')
}

/**
 * One statement that inserts rows sent to the rows API and answers how many arrived.
 * The rows are parameter $1, as a JSON array. Only the columns the rows name are written,
 * so a column they leave out gets its default.
 */
export function insertRowsSql(
  table: BundleTable,
  rows: Record<string, unknown>[],
  onConflict: 'error' | 'skip'
): string {
  const name = qualified(table.schema, table.name)
  const list = writableColumns(table, rows).map(quoteIdent).join(', ')
  return [
    `with arrived as (`,
    `  insert into ${name} (${list}) overriding system value`,
    `  select ${list} from jsonb_populate_recordset(null::${name}, $1::jsonb)`,
    onConflict === 'skip' ? `  on conflict do nothing` : '',
    `  returning 1`,
    `) select count(*)::int as inserted from arrived`,
  ]
    .filter(Boolean)
    .join('\n')
}

/** The columns that these rows name, in the order of the table */
export function writableColumns(table: BundleTable, rows: Record<string, unknown>[]): string[] {
  const sent = new Set(rows.flatMap((row) => Object.keys(row)))
  for (const key of sent) {
    const column = table.columns.find((candidate) => candidate.name === key)
    if (!column) throw new BundleError(`${table.schema}.${table.name} has no column "${key}"`)
    if (column.generated) {
      throw new BundleError(`"${key}" is computed by the database and cannot be written`)
    }
  }
  const named = table.columns.map((column) => column.name).filter((name) => sent.has(name))
  if (named.length === 0) throw new BundleError('The rows name no column')
  return named
}

/** Moves the counters of a table past the ids its rows brought with them */
export function syncSequencesSql(table: BundleTable): string[] {
  const name = qualified(table.schema, table.name)
  return table.columns
    .filter((column) => column.identity || /nextval\(/i.test(column.default ?? ''))
    .map(
      (column) =>
        `select setval(pg_get_serial_sequence(${quoteLiteral(name)}, ${quoteLiteral(column.name)}), ` +
        `greatest((select max(${quoteIdent(column.name)}) from ${name}), 1)) ` +
        `where pg_get_serial_sequence(${quoteLiteral(name)}, ${quoteLiteral(column.name)}) is not null`
    )
}

// ---------------------------------------------------------------------------
// socket.toml
// ---------------------------------------------------------------------------

const tomlString = (value: string) => JSON.stringify(String(value))
const tomlList = (values: string[]) => `[${values.map(tomlString).join(', ')}]`

export function writeManifest(manifest: BundleManifest): string {
  return [
    '# A Socket project bundle. Socket puts no key, password or secret of its own in it.',
    `format = ${manifest.format}`,
    '',
    '[project]',
    `name = ${tomlString(manifest.project.name)}`,
    `ref = ${tomlString(manifest.project.ref)}`,
    '',
    '[source]',
    `edition = ${tomlString(manifest.source.edition)}`,
    `version = ${tomlString(manifest.source.version)}`,
    `engine = ${tomlString(manifest.source.engine)}`,
    `engine_version = ${tomlString(manifest.source.engine_version)}`,
    `exported_at = ${tomlString(manifest.source.exported_at)}`,
    '',
    '[contents]',
    `schemas = ${tomlList(manifest.contents.schemas)}`,
    `tables = ${manifest.contents.tables}`,
    `policies = ${manifest.contents.policies}`,
    `functions = ${manifest.contents.functions}`,
    `buckets = ${manifest.contents.buckets}`,
    `server_functions = ${manifest.contents.server_functions}`,
    `server_functions_left_out = ${tomlList(manifest.contents.server_functions_left_out)}`,
    `seed = ${manifest.contents.seed}`,
    `seed_skipped = ${tomlList(manifest.contents.seed_skipped)}`,
    `webhooks_that_may_hold_keys = ${tomlList(manifest.contents.webhooks_that_may_hold_keys)}`,
    '',
  ].join('\n')
}

/**
 * Reads the parts of socket.toml an import needs. The file is flat: tables of
 * `key = value`, where a value is a string, a number, true or false, or a list of strings.
 */
export function readManifest(text: string): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = { '': {} }
  let section = ''
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line)
    if (header) {
      section = header[1]
      result[section] ??= {}
      continue
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line)
    if (!pair) throw new BundleError(`socket.toml, line ${index + 1}: cannot read "${line}"`)
    try {
      // The values this file uses are written the same way in TOML and in JSON
      result[section][pair[1]] = JSON.parse(pair[2])
    } catch {
      throw new BundleError(`socket.toml, line ${index + 1}: cannot read the value of ${pair[1]}`)
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// Reading a bundle that arrives
// ---------------------------------------------------------------------------

const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_. -]*)*$/

export type ParsedBundle = {
  format: number
  sourceEngine: string
  sourceEdition: string
  schema: BundleSchema
  postgresSql: string | null
  policies: BundlePolicy[]
  buckets: BundleBucket[]
  realtimeTables: { schema: string; table: string }[]
  extensions: { name: string; schema: string }[]
  seeds: { table: BundleTable; path: string; ndjson: string }[]
  /** Materialized views that the other install closed on the way out */
  closedViews: string[]
  /** Read by bundle-auth.ts */
  signIn: unknown
  /** Read by bundle-functions.ts, which knows what the install has */
  functions: { list: unknown; secrets: unknown; files: BundleFiles }
}

function readJson<T>(files: BundleFiles, path: string, fallback: T): T {
  if (files[path] === undefined) return fallback
  try {
    return JSON.parse(files[path]) as T
  } catch {
    throw new BundleError(`${path} is not valid JSON`)
  }
}

export function parseBundle(envelope: unknown): ParsedBundle {
  const files = (envelope as BundleEnvelope | null)?.files
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new BundleError('A bundle is sent as { "format": 1, "files": { "<path>": "<text>" } }')
  }
  for (const [path, content] of Object.entries(files)) {
    if (!SAFE_PATH.test(path) || path.includes('..')) {
      throw new BundleError(`Not a valid path in a bundle: ${path}`)
    }
    if (typeof content !== 'string') throw new BundleError(`${path} is not text`)
  }
  if (files['socket.toml'] === undefined) throw new BundleError('The bundle has no socket.toml')

  const manifest = readManifest(files['socket.toml'])
  const format = manifest['']?.format
  if (typeof format !== 'number' || !Number.isInteger(format) || format < 1) {
    throw new BundleError('socket.toml does not say which bundle format this is')
  }
  if (format > BUNDLE_FORMAT) {
    throw new BundleError(
      `This bundle is format ${format}, and this install reads up to format ${BUNDLE_FORMAT}. Update Socket to import it.`
    )
  }

  const schema = readJson<BundleSchema>(files, 'schema/tables.json', {
    schemas: [],
    enums: [],
    tables: [],
  })
  if (!Array.isArray(schema.schemas) || !Array.isArray(schema.tables)) {
    throw new BundleError('schema/tables.json must have "schemas" and "tables"')
  }
  schema.enums ??= []

  const seeds: ParsedBundle['seeds'] = []
  for (const path of Object.keys(files).sort()) {
    if (!path.startsWith('seed/') || !path.endsWith('.ndjson')) continue
    const table = schema.tables.find((t) => seedPath(t.schema, t.name) === path)
    if (!table) throw new BundleError(`${path} has rows for a table that schema/tables.json does not list`)
    seeds.push({ table, path, ndjson: files[path] })
  }

  return {
    format,
    sourceEngine: String(manifest.source?.engine ?? 'postgres'),
    sourceEdition: String(manifest.source?.edition ?? ''),
    closedViews: Array.isArray(manifest.contents?.closed_materialized_views)
      ? manifest.contents.closed_materialized_views.filter((name): name is string => typeof name === 'string')
      : [],
    schema,
    postgresSql: files['schema/postgres.sql'] ?? null,
    policies: readJson<BundlePolicy[]>(files, 'policies/policies.json', []),
    buckets: readJson<BundleBucket[]>(files, 'storage/buckets.json', []),
    realtimeTables: readJson<{ schema: string; table: string }[]>(files, 'realtime/tables.json', []),
    extensions: readJson<PostgresOnly>(files, 'schema/postgres-only.json', {}).extensions ?? [],
    seeds,
    signIn: readJson<unknown>(files, 'auth/config.json', {}),
    functions: {
      list: readJson<unknown>(files, 'functions/functions.json', []),
      secrets: readJson<unknown>(files, 'functions/secrets.json', []),
      files,
    },
  }
}

/** Schemas that belong to Socket and its services. A bundle never creates, replaces or drops them. */
export const RESERVED_SCHEMAS = new Set([
  'auth',
  'storage',
  'storage_catalog',
  'storage_vectors',
  'realtime',
  '_realtime',
  'extensions',
  'graphql',
  'graphql_public',
  'vault',
  'pgsodium',
  'pgsodium_masks',
  // Background jobs of the Storage service
  'pgboss_v12',
  'pgbouncer',
  'net',
  'cron',
  'supabase_functions',
  'supabase_migrations',
  '_analytics',
  '_socket_metadata',
  'ai',
  'information_schema',
  'pg_catalog',
  'pg_toast',
])

export const isReservedSchema = (schema: string) =>
  RESERVED_SCHEMAS.has(schema) || schema.startsWith('pg_') || schema.startsWith('_socket')

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export type ImportMode = 'create' | 'replace'

const names = (schemas: string[]) => schemas.map(quoteLiteral).join(', ')

/** A dump that says who may use what is made later */
const STATES_RIGHTS = /^alter default privileges\b/im

/** The schemas that are there before the import */
const schemasHere = (schemas: string[]) =>
  `create temporary table socket_import_here on commit drop as select nspname as schema from pg_namespace where nspname in (${names(schemas)});`

/**
 * In "create", a schema that was here keeps its own rights for what is made later, and a new one
 * takes those of the dump. This takes away what the dump said about the first kind.
 */
const RIGHTS_OF_DUMP_OFF = `do $rights$
declare item record;
begin
  for item in select distinct n.nspname as schema, d.defaclobjtype as kind, rights.grantee
    from pg_default_acl d
    join pg_namespace n on n.oid = d.defaclnamespace
    join pg_temp.socket_import_here here on here.schema = n.nspname
    cross join lateral aclexplode(d.defaclacl) as rights
    where d.defaclrole = current_user::regrole and d.defaclobjtype in ('r', 'S', 'f', 'T')
  loop
    execute format('alter default privileges in schema %I revoke all on %s from %s', item.schema,
      case item.kind when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' end,
      case item.grantee when 0 then 'public' else item.grantee::regrole::text end);
  end loop;
end $rights$;`

/**
 * Takes away what a bundle brings again. An extension can live in such a schema, "vector" does
 * in "public", and dropping the schema would take the extension along, and with it every column
 * of its types: the vectors of the AI tables. Then only the project's own things go.
 */
const replaceSchemas = (schemas: string[]) => `do $replace$
declare
  item record;
  place text;
  found text;
begin
  select string_agg(format('%I.%I.%I', n.nspname, c.relname, a.attname), ', ') into found
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid and c.relkind in ('r', 'p', 'm')
  join pg_namespace n on n.oid = c.relnamespace and n.nspname not in (${names(schemas)})
  join pg_type t on t.oid = a.atttypid and t.typnamespace in (select oid from pg_namespace where nspname in (${names(schemas)}))
  where not a.attisdropped
    and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass and d.deptype = 'e'
      and d.objid = case when t.typelem <> 0 and t.typlen = -1 then t.typelem else t.oid end);
  if found is not null then
    raise exception 'These columns in other schemas use types of a schema that would be made again, and would be lost: %', found;
  end if;

  foreach place in array array[${names(schemas)}]::text[] loop
    if not exists (select 1 from pg_extension e join pg_namespace n on n.oid = e.extnamespace where n.nspname = place) then
      execute format('drop schema if exists %I cascade', place);
      execute format('create schema %I', place);
      -- A dump describes the grants on "public" as changes from how Postgres ships it
      if place = 'public' then grant usage on schema public to public; end if;
      continue;
    end if;
    for item in
      select 1 as step, case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' when 'f' then 'foreign table' else 'table' end as kind,
        format('%I.%I', place, c.relname) as name
      from pg_class c
      where c.relnamespace = place::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
        and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
        -- The sequence of an identity column goes with its table, and cannot go alone
        and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'i' and c.relkind = 'S')
      union all
      select 2, 'routine', format('%I.%I(%s)', place, p.proname, pg_get_function_identity_arguments(p.oid))
      from pg_proc p
      where p.pronamespace = place::regnamespace
        and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      union all
      select 3, 'type', format('%I.%I', place, t.typname)
      from pg_type t
      left join pg_class c on c.oid = t.typrelid
      where t.typnamespace = place::regnamespace and (t.typtype in ('e', 'd', 'r') or c.relkind = 'c')
        and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e')
      order by 1, 2, 3
    loop
      execute format('drop %s if exists %s cascade', item.kind, item.name);
    end loop;
  end loop;
end $replace$;`

/**
 * The one script that writes a bundle into a Postgres database. It runs as one
 * transaction: either all of the bundle arrives or none of it.
 */
export function importSql(bundle: ParsedBundle, mode: ImportMode): string {
  const sql: string[] = []
  const userSchemas = bundle.schema.schemas

  for (const schema of userSchemas) {
    if (!SCHEMA_NAME.test(schema)) throw new BundleError(`Not a valid schema name: ${schema}`)
    if (isReservedSchema(schema)) {
      throw new BundleError(`The schema "${schema}" belongs to Socket and cannot come from a bundle`)
    }
  }
  for (const table of bundle.schema.tables) {
    if (!userSchemas.includes(table.schema)) {
      throw new BundleError(
        `Table ${table.schema}.${table.name} is in a schema that schema/tables.json does not list`
      )
    }
  }

  if (userSchemas.length > 0) sql.push(snapshotDefaultRights(userSchemas))
  if (mode === 'replace' && userSchemas.length > 0) sql.push(replaceSchemas(userSchemas))

  const fromPostgres = bundle.sourceEngine === 'postgres'
  if (fromPostgres) {
    for (const extension of bundle.extensions) {
      if (!/^[a-z_][a-z0-9_-]*$/i.test(extension.name)) {
        throw new BundleError(`Not a valid extension name: ${extension.name}`)
      }
      // One that lives in a schema of Socket's own is part of the install, not of the project
      if (!userSchemas.includes(extension.schema) && extension.schema !== 'extensions') continue
      sql.push(
        `create extension if not exists ${quoteIdent(extension.name)} with schema ${quoteIdent(extension.schema)};`
      )
    }
  }
  if (bundle.postgresSql !== null && fromPostgres) {
    if (userSchemas.length > 0) sql.push(schemasHere(userSchemas), DEFAULT_RIGHTS_OFF)
    sql.push(bundle.postgresSql)
    // The dump clears the search path for itself. What follows needs the usual one back.
    sql.push('reset search_path;')
  } else {
    sql.push(tablesSql(bundle.schema, { fromPostgres }))
    sql.push(grantsSql(bundle.schema, bundle.policies))
  }

  for (const policy of bundle.policies) {
    const inUserSchema = userSchemas.includes(policy.schema)
    // The dump already made the policies of the schemas it covers
    if (inUserSchema && bundle.postgresSql !== null && fromPostgres) continue
    // Outside the bundle's own schemas, only policies on files travel
    if (!inUserSchema && !(policy.schema === 'storage' && policy.table === 'objects')) {
      throw new BundleError(
        `Policy ${policy.name} is on ${policy.schema}.${policy.table}, which a bundle cannot change`
      )
    }
    sql.push(policySql(policy))
  }

  for (const bucket of bundle.buckets) {
    if (typeof bucket.id !== 'string' || !bucket.id) throw new BundleError('A bucket has no id')
    const types = bucket.allowed_mime_types
    sql.push(
      `insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values (` +
        `${quoteLiteral(bucket.id)}, ${quoteLiteral(bucket.name ?? bucket.id)}, ${bucket.public === true}, ` +
        `${Number.isFinite(bucket.file_size_limit) ? Number(bucket.file_size_limit) : 'null'}, ` +
        `${Array.isArray(types) ? `array[${types.map(quoteLiteral).join(', ')}]::text[]` : 'null'}) ` +
        `on conflict (id) do update set public = excluded.public, ` +
        `file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;`
    )
  }

  for (const entry of bundle.realtimeTables) {
    if (!userSchemas.includes(entry.schema)) continue
    const table = qualified(entry.schema, entry.table)
    sql.push(
      `do ${dollarQuote(
        `begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
       and schemaname = ${quoteLiteral(entry.schema)} and tablename = ${quoteLiteral(entry.table)}) then
    alter publication supabase_realtime add table ${table};
  end if;
end`,
        'realtime'
      )};`
    )
  }

  if (bundle.seeds.length > 0) {
    // Rows arrive table by table, in no order a foreign key would accept
    sql.push(`set local session_replication_role = 'replica';`)
    for (const seed of bundle.seeds) sql.push(seedSql(seed.table, seed.ndjson))
    sql.push(`set local session_replication_role = 'origin';`)
  }

  if (userSchemas.length > 0) {
    const dump = fromPostgres ? bundle.postgresSql : null
    if (mode === 'create') {
      if (dump !== null) sql.push(RIGHTS_OF_DUMP_OFF)
      sql.push(restoreDefaultRights())
    } else if (dump === null || (bundle.sourceEdition === 'php' && !STATES_RIGHTS.test(dump))) {
      // "replace" takes the rights of the dump. These two kinds of bundle say nothing about
      // what is made later, so the ones from before stay.
      sql.push(restoreDefaultRights())
    }
  }
  sql.push(`notify pgrst, 'reload schema';`)
  return sql.filter(Boolean).join('\n\n')
}
