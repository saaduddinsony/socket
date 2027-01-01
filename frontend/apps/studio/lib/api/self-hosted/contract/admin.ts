// What the admin API does. The routes in pages/api/socket/v1 check the key and
// the method, and call in here.

import {
  AuthConfigError,
  getAuthConfig,
  isAuthConfigWritable,
  updateAuthConfig,
} from '../auth-config'
import { AUTH_FIELDS } from '../auth-config.fields'
import { grantAllows, verifyAccessToken, type AccessTokenGrant } from '../access-tokens'
import { functionsStatus } from '../functions/runner'
import {
  createFunction,
  getFunction,
  listFunctions,
  listSecrets,
  updateFunction,
} from '../functions/store'
import { runSqlScript } from '../pg-tools'
import { ENSURE_READ_GROUP } from '../read-scope-shared'
import { ensureReadGroup } from '../management/login-role'
import { recordAudit } from '../team/audit'
import { currentStack, runWithDefaultStack } from '../project-stack'
import { listAnalyticsBuckets, listVectorBuckets } from '../special-buckets'
import { executeProjectSql } from '../project-role'
import {
  importSql,
  insertRowsSql,
  isReservedSchema,
  parseBundle,
  qualified,
  quoteIdent,
  quoteLiteral,
  syncSequencesSql,
  type BundleTable,
  type ImportMode,
  type ParsedBundle,
} from './bundle'
import { exportSignIn, planSignIn, type SignInAnswer } from './bundle-auth'
import { exportBundle, readTables, type ExportOptions } from './bundle-export'
import { planFunctions, type FunctionsAnswer, type KeptFunction } from './bundle-functions'
import { ContractAccessError, ContractInputError } from './caller'
import { buildCapabilities, type CapabilityFacts } from './capabilities'
import { parseExact, parseForUse } from './exact-json'
import {
  assertQuietParts,
  QUIET_USERS,
  quietRowsSql,
  silencedSql,
  type QuietAnswer,
  type QuietPart,
} from './quiet'

async function query<T>(sql: string, parameters?: unknown[], readOnly = true): Promise<T[]> {
  const { data, error } = await executeProjectSql<T>({ query: sql, parameters, readOnly, exactNumbers: true })
  if (error) throw error
  return data ?? []
}

async function fetchJson(url: string, key: string): Promise<unknown> {
  try {
    const response = await fetch(url, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000),
    })
    return response.ok ? await response.json() : null
  } catch {
    return null
  }
}

/** What the Auth service says about itself. It holds no secrets: any client may read it. */
export async function readAuthSettings(): Promise<CapabilityFacts['auth']> {
  const stack = currentStack()
  const settings = await fetchJson(`${stack.apiUrl}/auth/v1/settings`, stack.anonKey)
  return settings && typeof settings === 'object' ? (settings as CapabilityFacts['auth']) : null
}

async function readDatabase() {
  const [{ version } = { version: '' }] = await query<{ version: string }>(
    `select current_setting('server_version') as version`
  )
  const extensions = await query<{ extname: string }>(
    `select extname from pg_extension where extname <> 'plpgsql' order by 1`
  )
  return { version, extensions: extensions.map((row) => row.extname) }
}

export async function readCapabilities() {
  const stack = currentStack()
  const answers = (list: Promise<unknown>) => list.then(() => true).catch(() => false)
  const [database, auth, buckets, functions, vectorBuckets, analyticsBuckets] = await Promise.all([
    readDatabase(),
    readAuthSettings(),
    fetchJson(`${stack.apiUrl}/storage/v1/bucket`, stack.serviceKey),
    functionsStatus(stack),
    answers(listVectorBuckets()),
    answers(listAnalyticsBuckets()),
  ])
  const facts: CapabilityFacts = {
    ref: stack.ref,
    ownStack: stack.kind === 'stack',
    onJoinedServer: stack.kind === 'stack' && !!stack.serverId,
    services: stack.services,
    databaseVersion: database.version,
    extensions: database.extensions,
    auth,
    storageUp: Array.isArray(buckets),
    functionsUp: functions.running,
    vectorBuckets,
    analyticsBuckets,
  }
  return buildCapabilities(facts)
}

export async function readSettings(projectName: string) {
  const stack = currentStack()
  const [database, auth, schemas] = await Promise.all([
    readDatabase(),
    readAuthSettings(),
    query<{ schemas: string | null }>(
      `select current_setting('pgrst.db_schemas', true) as schemas`
    ).catch(() => []),
  ])
  return {
    project: { ref: stack.ref, name: projectName },
    api: {
      url: stack.publicUrl,
      schemas: (schemas[0]?.schemas || process.env.PGRST_DB_SCHEMAS || 'public')
        .split(',')
        .map((schema) => schema.trim())
        .filter(Boolean),
    },
    auth: auth ?? null,
    database: { engine: 'postgres', ...database },
  }
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export async function applySchema(sql: unknown, dryRun: boolean) {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new ContractInputError('Send the SQL to apply as { "sql": "..." }')
  }
  // The Data API learns of the change in the same transaction that makes it
  await runSqlScript(`${sql}\n;\nnotify pgrst, 'reload schema';\n`, { dryRun })
  return { applied: !dryRun, dry_run: dryRun }
}

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

/** The project's server functions with their files, and the names of its secrets */
async function readFunctions(): Promise<{ functions: KeptFunction[]; secrets: string[] }> {
  const { ref } = currentStack()
  const [list, secrets] = await Promise.all([listFunctions(ref), listSecrets(ref)])
  const functions = await Promise.all(list.map(({ slug }) => getFunction(ref, slug)))
  return {
    functions: functions.filter((found) => found !== null),
    secrets: secrets.map(({ name }) => name),
  }
}

export async function exportProject(options: ExportOptions) {
  const [authSettings, { functions, secrets }] = await Promise.all([
    readAuthSettings(),
    readFunctions(),
  ])
  return exportBundle({
    ...options,
    authSettings: authSettings ?? {},
    signIn: exportSignIn(getAuthConfig(), AUTH_FIELDS),
    functions,
    secretNames: secrets,
  })
}

export function schemasOf(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const schemas = String(value)
    .split(',')
    .map((schema) => schema.trim())
    .filter(Boolean)
  for (const schema of schemas) {
    if (isReservedSchema(schema)) {
      throw new ContractInputError(`The schema "${schema}" belongs to Socket and is not exported`)
    }
  }
  return schemas
}

export function importModeOf(value: unknown): ImportMode {
  if (value === undefined || value === null || value === '' || value === 'create') return 'create'
  if (value === 'replace') return 'replace'
  throw new ContractInputError('mode is "create" or "replace"')
}

/**
 * The database has changed by now, and that stays. So one function that cannot be written
 * does not hide what became of the others: the answer names it, and it can be sent again.
 */
async function saveFunctions({ write, answer }: ReturnType<typeof planFunctions>) {
  const { ref } = currentStack()
  const failed: FunctionsAnswer['failed'] = []
  for (const one of write) {
    try {
      if (!(await updateFunction(ref, one.slug, one))) await createFunction(ref, one)
    } catch (error) {
      failed.push({
        slug: one.slug,
        why: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const missed = new Set(failed.map(({ slug }) => slug))
  return {
    ...answer,
    written: answer.written.filter((slug) => !missed.has(slug)),
    failed,
  }
}

async function saveAuthAfter(
  bundle: ParsedBundle,
  mode: ImportMode,
  grant: AccessTokenGrant | null
): Promise<SignInAnswer> {
  const plan = await planAuth(bundle, mode, true)
  if (!grant) return named(plan.answer)
  try {
    const answer = saveAuth(plan)
    if (answer.changed.length > 0) {
      recordAudit({
        actorId: `token:${grant.id}`,
        actorEmail: `token "${grant.name}"`,
        action: 'auth.update',
        method: 'POST',
        path: '/socket/v1/admin/import',
        status: 200,
        projectRef: currentStack().ref,
      })
    }
    return answer
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    const names = Object.keys(plan.write)
    return {
      ...plan.answer,
      changed: [],
      left_out: [...plan.answer.left_out, ...names.map((name) => ({ name, why }))],
    }
  }
}

/** The sign-in settings that the bundle brings, looked at with the functions that are there now */
async function planAuth(bundle: ParsedBundle, mode: ImportMode, imported: boolean) {
  const rows = await query<{ name: string }>(
    `select distinct n.nspname || '.' || p.proname as name from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace where n.nspname <> 'pg_catalog'`
  )
  const here = new Set(rows.map(({ name }) => name))
  const arrives = (schema: string, name: string) => {
    const word = (text: string) => `"?${text.replace(/[^A-Za-z0-9_]/g, '\\$&')}"?`
    return new RegExp(`function\\s+${word(schema)}\\s*\\.\\s*${word(name)}\\s*\\(`, 'i').test(
      bundle.postgresSql ?? ''
    )
  }
  return planSignIn(
    bundle.signIn,
    {
      config: getAuthConfig(),
      fields: AUTH_FIELDS,
      has: (schema, name) =>
        imported || !bundle.schema.schemas.includes(schema)
          ? here.has(`${schema}.${name}`)
          : arrives(schema, name),
    },
    mode
  )
}

/** One setting that the Auth service would refuse does not stop the others */
function saveAuth({ write, answer }: ReturnType<typeof planSignIn>): SignInAnswer {
  const names = Object.keys(write)
  if (names.length === 0) return answer
  const refused = new Map<string, string>()
  if (!isAuthConfigWritable()) {
    for (const name of names) refused.set(name, 'The sign-in settings are read-only on this server')
  } else {
    try {
      updateAuthConfig(write)
    } catch (error) {
      if (!(error instanceof AuthConfigError)) throw error
      for (const name of names) {
        try {
          updateAuthConfig({ [name]: write[name] })
        } catch (one) {
          if (!(one instanceof AuthConfigError)) throw one
          refused.set(name, one.message)
        }
      }
    }
  }
  return {
    ...answer,
    changed: answer.changed.filter((name) => !refused.has(name)),
    left_out: [...answer.left_out, ...[...refused].map(([name, why]) => ({ name, why }))],
  }
}

/**
 * The key of a project changes what is in the project. Who may sign in there is for the people
 * who run it, so an import changes those settings only with an access token of theirs beside
 * the key. One that does not fit stops the import before anything is written.
 */
export async function settingsGrant(
  token: string | string[] | undefined
): Promise<AccessTokenGrant | null> {
  const sent = (Array.isArray(token) ? token[0] : token)?.trim()
  if (!sent) return null
  const grant = await runWithDefaultStack(() => verifyAccessToken(sent))
  if (!grant) {
    throw new ContractAccessError(
      401,
      'This access token is not valid here, or no longer. Nothing was imported.'
    )
  }
  if (!grantAllows(grant, 'settings_write', currentStack().ref)) {
    throw new ContractAccessError(
      403,
      'This access token may not change the settings of this project. Nothing was imported.'
    )
  }
  return grant
}

/** Without a grant the settings are named, and stay as they are */
const named = (answer: SignInAnswer): SignInAnswer => ({
  ...answer,
  changed: [],
  waiting: answer.changed,
})

export async function importProject(
  envelope: unknown,
  mode: ImportMode,
  dryRun: boolean,
  settings: AccessTokenGrant | null = null
) {
  const bundle = parseBundle(envelope)
  // Functions are not kept in the project's database, so everything that can be wrong with
  // them is looked at before the database changes
  const functions = planFunctions(bundle.functions, await readFunctions(), mode)
  const planned = await planAuth(bundle, mode, false)
  // A bundle's grants name the read-scope group, which is cluster-global, so it has to exist before
  // they run. Ensuring it first is a no-op once it exists; in a dry run it is rolled back with the rest.
  await runSqlScript(`${ENSURE_READ_GROUP}\n${importSql(bundle, mode)}`, { dryRun })
  if (!dryRun) {
    // The import may have brought the group a broad-read membership or added tables: refresh its
    // grants so it reads only the project's own data. Best-effort; a later read heals any gap.
    try {
      await ensureReadGroup()
    } catch (err) {
      console.error('Read-group refresh after import failed; a read will refresh it:', err)
    }
  }
  const written = dryRun ? functions.answer : await saveFunctions(functions)
  const looked = settings ? planned.answer : named(planned.answer)
  const auth = dryRun ? looked : await saveAuthAfter(bundle, mode, settings)
  return {
    imported: !dryRun,
    dry_run: dryRun,
    mode,
    summary: {
      schemas: bundle.schema.schemas,
      tables: bundle.schema.tables.length,
      policies: bundle.policies.length,
      buckets: bundle.buckets.length,
      seeded_tables: bundle.seeds.map((seed) => `${seed.table.schema}.${seed.table.name}`),
      functions: written.written.length + written.unchanged.length,
    },
    functions: written,
    auth,
    // Each shows all of its rows to whoever may read it, and where it comes from it did not
    closed_views: bundle.closedViews,
  }
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export const ROWS_PAGE_DEFAULT = 1000
export const ROWS_PAGE_MAX = 5000

export function parseTableName(value: unknown): { schema: string; name: string } {
  if (typeof value !== 'string' || !value) {
    throw new ContractInputError('Name the table as "table" or "schema.table"')
  }
  const parts = value.split('.')
  if (parts.length > 2 || parts.some((part) => !part)) {
    throw new ContractInputError('Name the table as "table" or "schema.table"')
  }
  const [schema, name] = parts.length === 2 ? parts : ['public', parts[0]]
  if (isReservedSchema(schema)) {
    throw new ContractInputError(`The rows API does not serve the schema "${schema}"`)
  }
  return { schema, name }
}

async function findTable(value: unknown): Promise<BundleTable> {
  const { schema, name } = parseTableName(value)
  const table = (await readTables([schema])).find((candidate) => candidate.name === name)
  if (!table) throw new ContractInputError(`There is no table ${schema}.${name}`)
  return table
}

export const encodeCursor = (value: unknown) =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

export function decodeCursor(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return null
  try {
    return JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'))
  } catch {
    throw new ContractInputError('"after" is not a cursor this API gave out')
  }
}

export function pageSize(value: unknown, fallback = ROWS_PAGE_DEFAULT, max = ROWS_PAGE_MAX) {
  if (value === undefined || value === null || value === '') return fallback
  const size = Number(value)
  if (!Number.isInteger(size) || size < 1) throw new ContractInputError('"limit" is a whole number above 0')
  return Math.min(size, max)
}

/**
 * One page of a table, in primary key order. `next` goes into `after` for the page that
 * follows, so a copy that stops half way picks up where it stopped. A table with no
 * primary key is read by position, which is only steady while nobody writes to it.
 * Gives the answer as JSON text.
 */
export async function readRows(tableName: unknown, after: unknown, limit: unknown) {
  const table = await findTable(tableName)
  const size = pageSize(limit)
  const cursor = decodeCursor(after)
  const name = qualified(table.schema, table.name)
  const key = table.primary_key

  // Each row is handed on as the text that Postgres wrote, so that no number loses a digit
  let found: { row: string }[]
  let offset = 0
  if (key.length > 0) {
    const types = key.map(
      (column) => table.columns.find((candidate) => candidate.name === column)!.native_type
    )
    if (cursor !== null && (!Array.isArray(cursor) || cursor.length !== key.length)) {
      throw new ContractInputError('"after" is not a cursor for this table')
    }
    const columns = key.map(quoteIdent).join(', ')
    const where = cursor
      ? `where (${columns}) > (${types.map((type, index) => `$${index + 1}::${type}`).join(', ')})`
      : ''
    found = await query(
      `select to_jsonb(the_row)::text as row from ${name} the_row ${where} order by ${columns} limit ${size + 1}`,
      cursor ? (cursor as unknown[]) : undefined
    )
  } else {
    offset = cursor === null ? 0 : Number(cursor)
    if (!Number.isInteger(offset) || offset < 0) {
      throw new ContractInputError('"after" is not a cursor for this table')
    }
    found = await query(
      `select to_jsonb(the_row)::text as row from ${name} the_row order by ctid limit ${size + 1} offset ${offset}`
    )
  }

  const more = found.length > size
  const page = found.slice(0, size).map((entry) => entry.row)
  const last = more ? (parseForUse(page[page.length - 1]) as Record<string, unknown>) : null
  const next =
    last && encodeCursor(key.length > 0 ? key.map((column) => last[column]) : offset + size)
  const about = JSON.stringify({ table: `${table.schema}.${table.name}`, primary_key: key })
  return `${about.slice(0, -1)},"rows":[${page.join(',')}],"next":${JSON.stringify(next)}}`
}

type QuietBody = { table?: unknown; rows?: unknown; parts?: unknown; on_conflict?: unknown }

const IN_USE =
  'Somebody else is writing to this table. Nothing of this page was written. Send it again.'

/** A page that waited too long for a table that others hold is one to send again */
const sayInUse = (error: unknown) => {
  if ((error as { code?: string })?.code === '55P03') (error as Error).message = IN_USE
  throw error
}

/** Rows that arrive without waking a trigger of the project, of one table or of several */
export async function writeQuietRows(body: QuietBody) {
  const sent = body.parts === undefined ? [{ table: body.table, rows: body.rows }] : body.parts
  if (!Array.isArray(sent) || sent.length === 0 || sent.some((part) => !part || typeof part !== 'object')) {
    throw new ContractInputError('Send "parts" as [ { "table": "...", "rows": [ { ... } ] } ]')
  }
  const conflict = conflictOf(body.on_conflict)
  const parts: QuietPart[] = []
  for (const part of sent) {
    parts.push({ table: await findTable(part.table), rows: rowsOf(part.rows) })
  }
  assertQuietParts(parts)
  if (parts.reduce((sum, part) => sum + part.rows.length, 0) > ROWS_PAGE_MAX) {
    throw new ContractInputError(`Send at most ${ROWS_PAGE_MAX} rows at a time`)
  }
  const full = parts.flatMap((part, index) => (part.rows.length > 0 ? [{ part, index }] : []))
  const [{ answer }] =
    full.length === 0
      ? [{ answer: { inserted: [], skipped: [], waiting: [], silenced: [] } as QuietAnswer }]
      : await query<{ answer: QuietAnswer }>(
          quietRowsSql(
            full.map(({ part }) => part),
            conflict
          ),
          undefined,
          false
        ).catch(sayInUse)
  const count = (list: number[], index: number) => list[full.findIndex((one) => one.index === index)] ?? 0
  const sum = (list: number[]) => list.reduce((all, one) => all + one, 0)
  return {
    quiet: true,
    inserted: sum(answer.inserted),
    skipped: sum(answer.skipped),
    parts: parts.map(({ table }, index) => ({
      table: `${table.schema}.${table.name}`,
      inserted: count(answer.inserted, index),
      skipped: count(answer.skipped, index),
      // An owner may count on one of these, such as a list of who changed what
      silenced: answer.silenced[full.findIndex((one) => one.index === index)] ?? [],
    })),
    // Not written yet: what they point at is not here. The caller sends them again.
    waiting: answer.waiting.map((one) => ({ ...one, part: full[one.part].index })),
  }
}

function rowsOf(rows: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new ContractInputError('Send the rows as { "table": "...", "rows": [ { ... } ] }')
  }
  return rows as Record<string, unknown>[]
}

function conflictOf(value: unknown): 'error' | 'skip' {
  const conflict = value ?? 'error'
  if (conflict !== 'error' && conflict !== 'skip') {
    throw new ContractInputError('on_conflict is "error" or "skip"')
  }
  return conflict
}

export async function writeRows(tableName: unknown, sent: unknown, onConflict: unknown) {
  const table = await findTable(tableName)
  const rows = rowsOf(sent)
  if (rows.length > ROWS_PAGE_MAX) {
    throw new ContractInputError(`Send at most ${ROWS_PAGE_MAX} rows at a time`)
  }
  const conflict = conflictOf(onConflict)
  if (rows.length === 0) return { table: `${table.schema}.${table.name}`, inserted: 0, skipped: 0 }

  const [{ inserted }] = await query<{ inserted: number }>(
    insertRowsSql(table, rows, conflict),
    [JSON.stringify(rows)],
    false
  )
  for (const statement of syncSequencesSql(table)) await query(statement, undefined, false)
  return {
    table: `${table.schema}.${table.name}`,
    inserted,
    skipped: rows.length - inserted,
  }
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export const USERS_PAGE_DEFAULT = 500
export const USERS_PAGE_MAX = 1000

const USER_COLUMNS = `id uuid, aud text, role text, email text, phone text, encrypted_password text,
  email_confirmed_at timestamptz, phone_confirmed_at timestamptz, raw_app_meta_data jsonb,
  raw_user_meta_data jsonb, created_at timestamptz, updated_at timestamptz,
  banned_until timestamptz, is_anonymous boolean, is_sso_user boolean`

/**
 * One page of the project's users, with their password hashes, so that they can sign in
 * on another install without a reset. This is the most sensitive answer the admin API gives.
 */
export async function readUsers(after: unknown, limit: unknown) {
  const size = pageSize(limit, USERS_PAGE_DEFAULT, USERS_PAGE_MAX)
  const cursor = decodeCursor(after)
  if (cursor !== null && typeof cursor !== 'string') {
    throw new ContractInputError('"after" is not a cursor this API gave out')
  }
  // An older sign-in service has no passkeys
  const [{ here }] = await query<{ here: boolean }>(
    `select to_regclass('auth.webauthn_credentials') is not null as here`
  )
  const passkeys = here
    ? '(select count(*)::int from auth.webauthn_credentials w where w.user_id = u.id)'
    : '0'
  // Each user is handed on as the text that Postgres wrote, so that no number in their details loses a digit
  const found = await query<{
    user: string
    second_steps: string[] | null
    passkeys: number
  }>(
    `select jsonb_build_object(
        'id', u.id, 'aud', u.aud, 'role', u.role, 'email', u.email, 'phone', u.phone,
        'encrypted_password', u.encrypted_password,
        'email_confirmed_at', u.email_confirmed_at, 'phone_confirmed_at', u.phone_confirmed_at,
        'raw_app_meta_data', u.raw_app_meta_data, 'raw_user_meta_data', u.raw_user_meta_data,
        'created_at', u.created_at, 'updated_at', u.updated_at, 'banned_until', u.banned_until,
        'is_anonymous', u.is_anonymous, 'is_sso_user', u.is_sso_user,
        'identities', coalesce((select jsonb_agg(jsonb_build_object(
            'provider', i.provider, 'provider_id', i.provider_id,
            'identity_data', i.identity_data, 'last_sign_in_at', i.last_sign_in_at,
            'created_at', i.created_at, 'updated_at', i.updated_at) order by i.created_at)
          from auth.identities i where i.user_id = u.id), '[]'::jsonb)
      )::text as "user",
      (select jsonb_agg(distinct f.factor_type) from auth.mfa_factors f
        where f.user_id = u.id and f.status = 'verified') as second_steps,
      ${passkeys} as passkeys
     from auth.users u
     ${cursor ? 'where u.id > $1::uuid' : ''}
     order by u.id limit ${size + 1}`,
    cursor ? [cursor] : undefined,
    // As the owner: the read-only login does not see password hashes, and a move needs them
    false
  )
  const more = found.length > size
  // What does not travel, so that whoever moves them knows before somebody signs in without it
  const users = found.slice(0, size).map((entry): Record<string, unknown> => {
    const left = {
      ...(entry.second_steps ? { second_steps: entry.second_steps } : {}),
      ...(entry.passkeys > 0 ? { passkeys: entry.passkeys } : {}),
    }
    const user = parseExact(entry.user) as Record<string, unknown>
    return Object.keys(left).length > 0 ? { ...user, left_behind: left } : user
  })
  const last = users[users.length - 1]
  return { users, next: more && last ? encodeCursor(last.id) : null }
}

/** Adds users that are not here yet. One whose id, email or phone is taken is skipped. */
export async function writeUsers(users: unknown, quiet = false) {
  if (!Array.isArray(users) || users.some((user) => !user || typeof user !== 'object' || !user.id)) {
    throw new ContractInputError('Send the users as { "users": [ { "id": "...", ... } ] }')
  }
  if (users.length > USERS_PAGE_MAX) {
    throw new ContractInputError(`Send at most ${USERS_PAGE_MAX} users at a time`)
  }
  const { ids: came, silenced } = users.length === 0 ? { ids: [], silenced: [] } : await insertUsers(users, quiet)
  const ids = new Set(came)
  const arrived = users.filter((user) => ids.has(String(user.id).toLowerCase()))
  const without = (left: (behind: Record<string, unknown>) => boolean) =>
    arrived.filter((user) => left(user.left_behind ?? {})).map((user) => user.id)
  return {
    // What the triggers named here do for a new user, nobody did for these
    ...(quiet ? { quiet: true, silenced } : {}),
    imported: ids.size,
    skipped: users.length - ids.size,
    // They had more than a password where they come from, and have only that here
    without_second_step: without((left) => Array.isArray(left.second_steps) && left.second_steps.length > 0),
    without_passkeys: without((left) => Number(left.passkeys) > 0),
  }
}

/** The ids of those who arrived. Users and their sign-ins go in together or not at all. */
async function insertUsers(users: unknown[], quiet: boolean): Promise<{ ids: string[]; silenced: string[] }> {
  const payload = `${quoteLiteral(JSON.stringify(users))}::jsonb`
  const [{ ids, silenced }] = await query<{ ids: string[] | null; silenced: string[] }>(
    `${quiet ? QUIET_USERS : ''}
     create temporary table socket_users on commit drop as select null::uuid as id limit 0;
     with arrived as (
       insert into auth.users (instance_id, id, aud, role, email, phone, encrypted_password,
          email_confirmed_at, phone_confirmed_at, raw_app_meta_data, raw_user_meta_data,
          created_at, updated_at, banned_until, is_anonymous, is_sso_user,
          confirmation_token, recovery_token, email_change_token_new, email_change)
       select '00000000-0000-0000-0000-000000000000', x.id, coalesce(x.aud, 'authenticated'),
          coalesce(x.role, 'authenticated'), x.email, x.phone, x.encrypted_password,
          x.email_confirmed_at, x.phone_confirmed_at,
          coalesce(x.raw_app_meta_data, '{}'::jsonb), coalesce(x.raw_user_meta_data, '{}'::jsonb),
          coalesce(x.created_at, now()), coalesce(x.updated_at, now()), x.banned_until,
          coalesce(x.is_anonymous, false), coalesce(x.is_sso_user, false), '', '', '', ''
       from jsonb_to_recordset(${payload}) as x(${USER_COLUMNS})
       on conflict do nothing
       returning id)
     insert into pg_temp.socket_users select id from arrived;
     -- Only for the users that just arrived: a skipped one keeps the sign-ins it has
     insert into auth.identities (provider_id, user_id, identity_data, provider,
        last_sign_in_at, created_at, updated_at)
     select i.provider_id, (u.value->>'id')::uuid, coalesce(i.identity_data, '{}'::jsonb),
        i.provider, i.last_sign_in_at, coalesce(i.created_at, now()), coalesce(i.updated_at, now())
     from jsonb_array_elements(${payload}) as u(value)
     cross join lateral jsonb_to_recordset(coalesce(u.value->'identities', '[]'::jsonb))
       as i(provider text, provider_id text, identity_data jsonb, last_sign_in_at timestamptz,
            created_at timestamptz, updated_at timestamptz)
     where (u.value->>'id')::uuid in (select id from pg_temp.socket_users)
       and i.provider is not null and i.provider_id is not null
     on conflict do nothing;
     select jsonb_agg(id) as ids, ${silencedSql('auth.users', 'auth.identities')} as silenced from pg_temp.socket_users;`,
    undefined,
    false
  )
  return { ids: ids ?? [], silenced }
}
