// Reads the current project's database into a bundle.

import type { Readable } from 'node:stream'

import { readCode, TOP_LEVEL, type ScanState } from '../dump-scan'
import { startPgTool, toSchemaPattern } from '../pg-tools'
import { currentStack } from '../project-stack'
import { executeProjectSql } from '../project-role'
import {
  isReservedSchema,
  neutralType,
  ruleOfPolicy,
  seedPath,
  writeManifest,
  type BundleBucket,
  type BundleColumn,
  type BundleEnvelope,
  type BundleFiles,
  type BundlePolicy,
  type BundleSchema,
  type BundleTable,
  type PolicyAction,
  type PostgresOnly,
} from './bundle'
import type { SignInConfig } from './bundle-auth'
import { functionFiles, type KeptFunction } from './bundle-functions'
import { BUNDLE_FORMAT, SOCKET_RELEASE } from './version'
import { argumentsOf, mayHoldKey, type MayHoldKey } from './webhook-keys'

/** A bundle is a text document. Rows beyond these limits travel through the rows API instead. */
export const SEED_ROWS_PER_TABLE = 5000
export const SEED_BYTES_TOTAL = 4 * 1024 * 1024

async function rows<T>(query: string, parameters?: unknown[]): Promise<T[]> {
  const { data, error } = await executeProjectSql<T>({ query, parameters, readOnly: true, exactNumbers: true })
  if (error) throw error
  return data ?? []
}

export async function userSchemas(): Promise<string[]> {
  const found = await rows<{ nspname: string }>(
    `select nspname from pg_namespace
     where nspname !~ '^pg_' and nspname <> 'information_schema' order by nspname`
  )
  return found.map((row) => row.nspname).filter((schema) => !isReservedSchema(schema))
}

type TableRow = {
  schema: string
  name: string
  row_security: boolean
  part_of?: string | null
  columns: (Omit<BundleColumn, 'type' | 'portable'> & { is_enum: boolean })[]
  constraints: {
    name: string
    type: 'p' | 'u' | 'f' | 'c' | string
    columns: string[] | null
    definition: string
    ref_schema: string | null
    ref_table: string | null
    ref_columns: string[] | null
    on_delete: string
    on_update: string
  }[]
  indexes: { name: string; definition: string }[]
}

const KEY_ACTIONS: Record<string, string> = {
  a: 'no action',
  r: 'restrict',
  c: 'cascade',
  n: 'set null',
  d: 'set default',
}

const TABLES_SQL = `
select n.nspname as schema, c.relname as name, c.relrowsecurity as row_security,
  case when c.relispartition then (
    select pn.nspname || '.' || p.relname from pg_class p join pg_namespace pn on pn.oid = p.relnamespace
    where p.oid = pg_partition_root(c.oid)) end as part_of,
  (select coalesce(json_agg(json_build_object(
      'name', a.attname,
      'native_type', format_type(a.atttypid, a.atttypmod),
      'is_enum', t.typtype = 'e',
      'nullable', not a.attnotnull,
      'default', pg_get_expr(d.adbin, d.adrelid),
      'identity', case a.attidentity when 'a' then 'always' when 'd' then 'by default' end,
      'generated', a.attgenerated <> ''
    ) order by a.attnum), '[]'::json)
    from pg_attribute a
    join pg_type t on t.oid = a.atttypid
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
  (select coalesce(json_agg(json_build_object(
      'name', con.conname,
      'type', con.contype,
      'columns', (select json_agg(att.attname order by k.ord)
                  from unnest(con.conkey) with ordinality k(attnum, ord)
                  join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k.attnum),
      'definition', pg_get_constraintdef(con.oid),
      'ref_schema', rn.nspname,
      'ref_table', rc.relname,
      'ref_columns', (select json_agg(att.attname order by k.ord)
                      from unnest(con.confkey) with ordinality k(attnum, ord)
                      join pg_attribute att on att.attrelid = con.confrelid and att.attnum = k.attnum),
      'on_delete', con.confdeltype,
      'on_update', con.confupdtype
    ) order by con.conname), '[]'::json)
    from pg_constraint con
    left join pg_class rc on rc.oid = con.confrelid
    left join pg_namespace rn on rn.oid = rc.relnamespace
    where con.conrelid = c.oid
      -- Postgres keeps a link to a split table once more for each part of it
      and not exists (select 1 from pg_constraint up where up.oid = con.conparentid and up.conrelid = con.conrelid)) as constraints,
  (select coalesce(json_agg(json_build_object(
      'name', ic.relname, 'definition', pg_get_indexdef(i.indexrelid)) order by ic.relname), '[]'::json)
    from pg_index i
    join pg_class ic on ic.oid = i.indexrelid
    where i.indrelid = c.oid
      and not exists (select 1 from pg_constraint con where con.conindid = i.indexrelid)) as indexes
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r', 'p') and n.nspname = any($1::text[])
  and not exists (select 1 from pg_depend dep where dep.objid = c.oid and dep.deptype = 'e')
order by n.nspname, c.relname`

/** The tables of the given schemas, as a bundle describes them */
export async function readTables(schemas: string[]): Promise<BundleTable[]> {
  return (await rows<TableRow>(TABLES_SQL, [schemas])).map(toBundleTable)
}

export function toBundleTable(row: TableRow): BundleTable {
  const columns: BundleColumn[] = row.columns.map(({ is_enum, ...column }) => {
    const type = neutralType(column.native_type, is_enum)
    return { ...column, type, portable: type !== 'other' }
  })
  const primary = row.constraints.find((constraint) => constraint.type === 'p')
  return {
    schema: row.schema,
    name: row.name,
    columns,
    primary_key: primary?.columns ?? [],
    foreign_keys: row.constraints
      .filter((constraint) => constraint.type === 'f')
      .map((constraint) => ({
        name: constraint.name,
        columns: constraint.columns ?? [],
        references: {
          schema: constraint.ref_schema ?? '',
          table: constraint.ref_table ?? '',
          columns: constraint.ref_columns ?? [],
        },
        on_delete: KEY_ACTIONS[constraint.on_delete] ?? 'no action',
        on_update: KEY_ACTIONS[constraint.on_update] ?? 'no action',
      })),
    unique: row.constraints
      .filter((constraint) => constraint.type === 'u')
      .map((constraint) => ({ name: constraint.name, columns: constraint.columns ?? [] })),
    checks: row.constraints
      .filter((constraint) => constraint.type === 'c')
      .map((constraint) => ({ name: constraint.name, expression: constraint.definition })),
    indexes: row.indexes,
    row_security: row.row_security,
    ...(row.part_of ? { part_of: row.part_of } : {}),
  }
}

type PolicyRow = {
  schemaname: string
  tablename: string
  policyname: string
  permissive: string
  roles: string[]
  cmd: string
  qual: string | null
  with_check: string | null
}

export function toBundlePolicy(row: PolicyRow): BundlePolicy {
  const policy = {
    schema: row.schemaname,
    table: row.tablename,
    name: row.policyname,
    action: row.cmd.toLowerCase() as PolicyAction,
    roles: row.roles.filter((role) => role !== 'public'),
    permissive: row.permissive.toUpperCase() === 'PERMISSIVE',
    using: row.qual,
    check: row.with_check,
  }
  const rule = ruleOfPolicy(policy)
  return { ...policy, rule, postgres_only: rule === null }
}

async function collect(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** The schema as Postgres writes it, without the lines that change from one dump to the next. */
async function dumpSchemas(schemas: string[]): Promise<string> {
  if (schemas.length === 0) return ''
  const dump = startPgTool('pg_dump', [
    '--schema-only',
    '--no-owner',
    ...schemas.map((schema) => `--schema=${toSchemaPattern(schema)}`),
  ])
  dump.process.stdin?.end()
  const [text] = await Promise.all([collect(dump.process.stdout as Readable), dump.done])
  return withoutNoise(text)
}

/** Only lines of the dump's own go. The same words inside the text of a function are somebody's code. */
export function withoutNoise(dump: string): string {
  let state: ScanState = TOP_LEVEL
  return dump
    .split('\n')
    .filter((line) => {
      const inside = state.body !== null || state.inString
      const noise =
        /^\\(un)?restrict [A-Za-z0-9]+\r?$/.test(line) ||
        // Which version of the tool wrote the file says nothing about the project
        /^-- Dumped (from database|by pg_dump) version /.test(line) ||
        // Written by newer tools, and unknown to the Postgres it was dumped from
        /^SET transaction_timeout = [^;]+;\r?$/.test(line)
      if (!inside && noise) return false
      state = readCode(line, state).st
      return true
    })
    .join('\n')
}

export type ExportOptions = {
  seed?: boolean
  /** Only these schemas. Left out: every schema of the project. */
  schemas?: string[]
  projectName?: string
  /** Sign-in settings to put in the bundle. They hold no secrets. */
  authSettings?: Record<string, unknown>
  /** The settings that travel, as bundle-auth.ts picked them */
  signIn?: SignInConfig
  /** The project's server functions, and the names of their secrets */
  functions?: KeptFunction[]
  secretNames?: string[]
}

/** The webhooks of these schemas that may hold a key */
async function webhooksWithKeys(schemas: string[]): Promise<MayHoldKey[]> {
  const found = await rows<{ schema: string; table: string; trigger: string; args: string }>(
    `select n.nspname as schema, c.relname as table, t.tgname as trigger, encode(t.tgargs, 'hex') as args
     from pg_trigger t
     join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     join pg_proc p on p.oid = t.tgfoid join pg_namespace o on o.oid = p.pronamespace
     where not t.tgisinternal and t.tgparentid = 0 and n.nspname = any($1::text[])
       and o.nspname = 'supabase_functions' and p.proname = 'http_request'
     order by 1, 2, 3`,
    [schemas]
  )
  return found.flatMap(({ args, ...trigger }) => {
    const held = mayHoldKey(argumentsOf(args))
    return held ? [{ ...trigger, ...held }] : []
  })
}

export async function exportBundle(options: ExportOptions = {}): Promise<BundleEnvelope> {
  const stack = currentStack()
  const all = await userSchemas()
  const schemas = options.schemas ? all.filter((schema) => options.schemas!.includes(schema)) : all
  // Policies on files and the buckets belong to the project as a whole
  const whole = !options.schemas

  const [tableRows, enums, policyRows, functions, triggers, views, extensions, buckets, realtime] =
    await Promise.all([
      rows<TableRow>(TABLES_SQL, [schemas]),
      rows<{ schema: string; name: string; values: string[] }>(
        `select n.nspname as schema, t.typname as name,
                (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e
                 where e.enumtypid = t.oid) as values
         from pg_type t join pg_namespace n on n.oid = t.typnamespace
         where t.typtype = 'e' and n.nspname = any($1::text[])
           and not exists (select 1 from pg_depend dep where dep.objid = t.oid and dep.deptype = 'e')
         order by 1, 2`,
        [schemas]
      ),
      rows<PolicyRow>(
        `select schemaname, tablename, policyname, permissive, array_to_json(roles) as roles,
                cmd, qual, with_check
         from pg_policies
         where schemaname = any($1::text[])
            or ($2::boolean and schemaname = 'storage' and tablename = 'objects')
         order by schemaname, tablename, policyname`,
        [schemas, whole]
      ),
      rows<{ schema: string; name: string; arguments: string; language: string }>(
        `select n.nspname as schema, p.proname as name,
                pg_get_function_identity_arguments(p.oid) as arguments, l.lanname as language
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         join pg_language l on l.oid = p.prolang
         where n.nspname = any($1::text[])
           and not exists (select 1 from pg_depend dep where dep.objid = p.oid and dep.deptype = 'e')
         order by 1, 2, 3`,
        [schemas]
      ),
      rows<{ schema: string; table: string; name: string }>(
        `select n.nspname as schema, c.relname as table, t.tgname as name
         from pg_trigger t
         join pg_class c on c.oid = t.tgrelid
         join pg_namespace n on n.oid = c.relnamespace
         where not t.tgisinternal and t.tgparentid = 0 and n.nspname = any($1::text[])
         order by 1, 2, 3`,
        [schemas]
      ),
      rows<{ schema: string; name: string; materialized: boolean }>(
        `select n.nspname as schema, c.relname as name, c.relkind = 'm' as materialized
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('v', 'm') and n.nspname = any($1::text[])
           and not exists (select 1 from pg_depend dep where dep.objid = c.oid and dep.deptype = 'e')
         order by 1, 2`,
        [schemas]
      ),
      rows<{ name: string; schema: string; version: string }>(
        `select e.extname as name, n.nspname as schema, e.extversion as version
         from pg_extension e join pg_namespace n on n.oid = e.extnamespace
         where e.extname <> 'plpgsql' order by 1`
      ),
      whole
        ? rows<BundleBucket>(
            `select id, name, public, file_size_limit, allowed_mime_types
             from storage.buckets order by id`
          ).catch(() => [] as BundleBucket[])
        : Promise.resolve([] as BundleBucket[]),
      rows<{ schema: string; table: string }>(
        `select schemaname as schema, tablename as table from pg_publication_tables
         where pubname = 'supabase_realtime' and schemaname = any($1::text[]) order by 1, 2`,
        [schemas]
      ),
    ])
  const [{ version: engineVersion } = { version: '' }] = await rows<{ version: string }>(
    `select current_setting('server_version') as version`
  )

  const tables = tableRows.map(toBundleTable)
  const policies = policyRows.map(toBundlePolicy)
  const schema: BundleSchema = { schemas, enums, tables }

  const postgresOnly: PostgresOnly = {
    extensions,
    functions,
    triggers,
    views,
    columns: tables.flatMap((table) =>
      table.columns
        .filter((column) => !column.portable)
        .map((column) => ({
          schema: table.schema,
          table: table.name,
          column: column.name,
          native_type: column.native_type,
        }))
    ),
    policies: policies
      .filter((policy) => policy.postgres_only)
      .map(({ schema, table, name }) => ({ schema, table, name })),
  }

  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
  const files: BundleFiles = {
    'schema/tables.json': json(schema),
    'schema/postgres.sql': await dumpSchemas(schemas),
    'schema/postgres-only.json': json(postgresOnly),
    'policies/policies.json': json(policies),
    'storage/buckets.json': json(buckets),
    'realtime/tables.json': json(realtime),
    // Like the buckets, they belong to the project as a whole
    ...functionFiles(
      whole ? (options.functions ?? []) : [],
      whole ? (options.secretNames ?? []) : []
    ),
    'auth/settings.json': json(options.authSettings ?? {}),
    ...(whole ? { 'auth/config.json': json(options.signIn ?? {}) } : {}),
  }

  const seedSkipped: string[] = []
  if (options.seed) {
    let bytes = 0
    for (const table of tables) {
      // Its rows are in the file of the whole table
      if (table.part_of) continue
      const label = `${table.schema}.${table.name}`
      const name = `"${table.schema.replace(/"/g, '""')}"."${table.name.replace(/"/g, '""')}"`
      const order = table.primary_key.map((column) => `"${column.replace(/"/g, '""')}"`).join(', ')
      const found = await rows<{ row: string }>(
        `select to_jsonb(the_row)::text as row from ${name} the_row ${order ? `order by ${order}` : ''}
         limit ${SEED_ROWS_PER_TABLE + 1}`
      )
      if (found.length === 0) continue
      const text = `${found.map(({ row }) => row).join('\n')}\n`
      bytes += Buffer.byteLength(text)
      if (found.length > SEED_ROWS_PER_TABLE || bytes > SEED_BYTES_TOTAL) {
        bytes -= Buffer.byteLength(text)
        seedSkipped.push(label)
        continue
      }
      files[seedPath(table.schema, table.name)] = text
    }
  }

  const mayHoldKeys = await webhooksWithKeys(schemas)
  files['socket.toml'] = writeManifest({
    format: BUNDLE_FORMAT,
    project: { name: options.projectName ?? stack.ref, ref: stack.ref },
    source: {
      edition: 'full',
      version: SOCKET_RELEASE,
      engine: 'postgres',
      engine_version: engineVersion,
      exported_at: new Date().toISOString(),
    },
    contents: {
      schemas,
      tables: tables.length,
      policies: policies.length,
      functions: functions.length,
      buckets: buckets.length,
      server_functions: whole ? (options.functions ?? []).length : 0,
      server_functions_left_out: [],
      seed: !!options.seed,
      seed_skipped: seedSkipped,
      webhooks_that_may_hold_keys: mayHoldKeys.map((one) => `${one.schema}.${one.table}.${one.trigger}`),
    },
  })

  return { format: BUNDLE_FORMAT, files, may_hold_keys: mayHoldKeys }
}
