// Tables of a remote MySQL or MariaDB database, shown live in a project's own Postgres.
//
// Postgres reads them through the MySQL wrapper of the `wrappers` extension, which comes with
// the Postgres 17 image. The image of Postgres 15 has an older one without it. The list of
// connections is one of Socket's own tables in the default database. Everything else is made
// in the project's database as the owner of the project, never as a superuser: the names in
// it come from a server that Socket does not know.

import {
  ensureMetadataSchema,
  getProjectStack,
  isProjectStackPaused,
  mysqlPurpose,
} from './metadata'
import {
  assertTargetSchema,
  connectMySql,
  describeConnectionError,
  quoteIdent,
  quoteLiteral,
} from './mysql-migration'
import { SettingsError } from './project-settings'
import { currentStack, runWithDefaultStack, runWithProjectStack } from './project-stack'
import { executeProjectSql } from './project-role'
import { executeQuery } from './query'
import { databaseMark, readSecret, storeSecret } from './server-keys'

/** The first `wrappers` with a MySQL wrapper that can also read the list of tables. */
const NEEDS_WRAPPERS = [0, 6, 1]
const FDW = 'socket_mysql'
/** How often a connection can look for new tables by itself, in minutes */
export const SYNC_INTERVALS = { min: 5, max: 7 * 24 * 60 }

export type MySQLConnector = {
  id: number
  project_ref: string
  name: string
  host: string
  port: number
  database_name: string
  username: string
  foreign_schema: string
  status: string
  auto_sync_enabled: boolean
  sync_interval_mins: number
  last_synced_at: string | null
  sync_status: string
  last_error: string | null
  table_count: number
  created_at: string
}

export type MySQLSupport = {
  available: boolean
  /** `postgres`: the project's Postgres has to move to 17 first. `extension`: this one has no wrapper. */
  reason: 'postgres' | 'extension' | null
  postgres: number | null
}

export type MySQLTable = {
  table_name: string
  column_count: number
  columns: { column_name: string; data_type: string; is_nullable: string }[]
}

const COLUMNS = `id, project_ref, name, host, port, database_name, username, foreign_schema, status,
  auto_sync_enabled, sync_interval_mins, last_synced_at, sync_status, last_error, table_count, created_at`

let tableReadyFor: string | null = null

/** Socket's own record of the connections */
async function records<T>(query: string, parameters?: unknown[]): Promise<T[]> {
  if (tableReadyFor !== databaseMark()) {
    await ensureMetadataSchema()
    const { error } = await runWithDefaultStack(() =>
      executeQuery({
        query: `
          ALTER TABLE _socket_metadata.remote_mysql_servers ADD COLUMN IF NOT EXISTS last_error TEXT;
          ALTER TABLE _socket_metadata.remote_mysql_servers ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;`,
      })
    )
    if (error) throw error
    tableReadyFor = databaseMark()
  }
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>({ query, parameters }))
  if (error) throw error
  return data ?? []
}

/** The project's own database */
async function project<T = unknown>(query: string, parameters?: unknown[]): Promise<T[]> {
  const { data, error } = await executeProjectSql<T>({ query, parameters })
  if (error) throw error
  return data ?? []
}

const newerOrSame = (version: string, than: number[]) => {
  const parts = version.split('.').map((part) => parseInt(part, 10) || 0)
  for (let i = 0; i < than.length; i++) {
    if ((parts[i] ?? 0) !== than[i]) return (parts[i] ?? 0) > than[i]
  }
  return true
}

export async function mysqlSupport(): Promise<MySQLSupport> {
  const [row] = await project<{ version: number; wrappers: string | null }>(`
    SELECT current_setting('server_version_num')::int AS version,
      (SELECT default_version FROM pg_available_extensions WHERE name = 'wrappers') AS wrappers`)
  const postgres = row ? Math.floor(row.version / 10000) : null
  const available = !!row?.wrappers && newerOrSame(row.wrappers, NEEDS_WRAPPERS)
  return {
    available,
    postgres,
    reason: available ? null : postgres !== null && postgres < 17 ? 'postgres' : 'extension',
  }
}

const NOT_SUPPORTED = {
  postgres:
    'Live MySQL tables need Postgres 17. Move this project to it under Database > Postgres version, or copy the tables with Database > Import and export.',
  extension:
    'The database of this project has no MySQL wrapper. You can still copy the tables with Database > Import and export.',
}

/** Makes sure the project's database can talk to MySQL at all. */
async function prepareDatabase() {
  const support = await mysqlSupport()
  if (!support.available) throw new SettingsError(NOT_SUPPORTED[support.reason ?? 'extension'])
  await project(`
    CREATE EXTENSION IF NOT EXISTS wrappers WITH SCHEMA extensions;
    CREATE EXTENSION IF NOT EXISTS supabase_vault;`)
  await project(`
    DO $socket$
    DECLARE place text;
    BEGIN
      SELECT extnamespace::regnamespace::text INTO place FROM pg_extension WHERE extname = 'wrappers';
      -- Whoever reads a remote table adds to the wrapper's own counters as well
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %s.wrappers_fdw_stats TO service_role', place);
      IF EXISTS (SELECT FROM pg_foreign_data_wrapper WHERE fdwname = ${quoteLiteral(FDW)}) THEN RETURN; END IF;
      -- A database that came from an older version can hold the extension as it was there
      IF to_regprocedure(place || '.mysql_fdw_handler()') IS NULL THEN
        ALTER EXTENSION wrappers UPDATE;
      END IF;
      EXECUTE format('CREATE FOREIGN DATA WRAPPER ${FDW} HANDLER %s.mysql_fdw_handler VALIDATOR %s.mysql_fdw_validator', place, place);
    END $socket$;`)
}

type Address = {
  host: string
  port: number
  database_name: string
  username: string
  password: string
}

/** The address as the wrapper reads it. */
export function connectionUrl({ host, port, database_name, username, password }: Address) {
  const place = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const part = encodeURIComponent
  return `mysql://${part(username)}:${part(password)}@${place}:${port}/${part(database_name)}`
}

export function parseAddress(body: Record<string, unknown>): Address {
  const text = (name: string, label: string) => {
    const value = typeof body[name] === 'string' ? (body[name] as string).trim() : ''
    if (!value) throw new SettingsError(`${label} is missing`)
    return value
  }
  const host = text('host', 'The host')
  // Letters, digits, dots and hyphens, or an IPv6 address. Anything else would change the address.
  if (
    !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host) &&
    !/^\[?[0-9A-Fa-f:.]+\]?$/.test(host)
  ) {
    throw new SettingsError('The host is a name or an IP address, without a path or a port')
  }
  const port = body.port === undefined || body.port === '' ? 3306 : Number(body.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SettingsError('The port is a number from 1 to 65535')
  }
  if (typeof body.password !== 'string' || !body.password) {
    throw new SettingsError('The password is missing')
  }
  return {
    host,
    port,
    database_name: text('database_name', 'The database name'),
    username: text('username', 'The username'),
    password: body.password,
  }
}

/**
 * Connects once from the dashboard, which can say what is wrong. The wrapper only says that
 * something is. A project on a joined server reaches MySQL from there, so it has to do without.
 */
async function assertReachable(address: Address) {
  if (currentStack().serverId) return
  const config = {
    host: address.host,
    port: address.port,
    user: address.username,
    password: address.password,
    database: address.database_name,
  }
  try {
    const connection = await connectMySql(config)
    await connection.end().catch(() => {})
  } catch (error) {
    throw new SettingsError(
      error instanceof Error && error.name === 'MySqlMigrationError'
        ? error.message
        : describeConnectionError(error, config).message
    )
  }
}

const REFUSED = /mysql connection or query error/i

function explain(error: unknown, address: Pick<Address, 'host' | 'port'>): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (!REFUSED.test(message)) return error instanceof Error ? error : new Error(message)
  return new SettingsError(
    `The database of this project cannot read from MySQL at ${address.host}:${address.port}. Its connection is not encrypted, so a MySQL server that only takes encrypted connections refuses it.`
  )
}

/** Keeps the address in the project's vault, so that it is in no table anyone can list. */
async function putSecret(name: string, url: string): Promise<string> {
  const [existing] = await project<{ id: string }>(
    `SELECT id::text AS id FROM vault.secrets WHERE name = $1`,
    [name]
  )
  if (existing) {
    await project(`SELECT vault.update_secret($1::uuid, $2)`, [existing.id, url])
    return existing.id
  }
  const [made] = await project<{ id: string }>(
    `SELECT vault.create_secret($1, $2, 'Address of a remote MySQL database, made by Socket')::text AS id`,
    [url, name]
  )
  return made.id
}

const dropSecret = (name: string) => project(`DELETE FROM vault.secrets WHERE name = $1`, [name])

/**
 * Who may use the tables of a remote MySQL server. They have no row security, so visitors and
 * signed-in app users get nothing: an operator who adds the schema to the Data API would
 * otherwise open the whole remote database to them.
 */
export function foreignSchemaGrants(schema: string) {
  const name = quoteIdent(schema)
  return [
    `REVOKE ALL ON ALL TABLES IN SCHEMA ${name} FROM anon, authenticated;`,
    `REVOKE ALL ON SCHEMA ${name} FROM anon, authenticated;`,
    `GRANT USAGE ON SCHEMA ${name} TO service_role;`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${name} TO service_role;`,
  ].join('\n')
}

const serverName = (schema: string) => `socket_mysql_${schema}`.slice(0, 63)
const secretName = (schema: string) => `socket_mysql:${schema}`

/**
 * Brings the tables of a schema in line with the remote database, all of it or nothing. A table
 * that did not change stays as it is, with the views built on it. One that changed or is gone
 * is only taken away when nothing else needs it: Postgres says what does.
 */
export function syncSql(schema: string, server: string, database: string) {
  const staging = `${schema.slice(0, 50)}__socket_new`
  return `
    DO $socket$
    DECLARE
      target constant text := ${quoteLiteral(schema)};
      staging constant text := ${quoteLiteral(staging)};
      source constant oid := (SELECT oid FROM pg_foreign_server WHERE srvname = ${quoteLiteral(server)});
      found record;
      current record;
      names text[] := '{}';
    BEGIN
      EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', staging);
      EXECUTE format('CREATE SCHEMA %I', staging);
      EXECUTE format('IMPORT FOREIGN SCHEMA %I FROM SERVER %I INTO %I',
        ${quoteLiteral(database)}, ${quoteLiteral(server)}, staging);
      FOR found IN
        SELECT c.relname, t.ftoptions, (
          SELECT array_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull ORDER BY a.attnum)
          FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS shape
        FROM pg_class c JOIN pg_foreign_table t ON t.ftrelid = c.oid
        WHERE c.relnamespace = staging::regnamespace
      LOOP
        names := names || found.relname::text;
        SELECT c.oid, t.ftserver, t.ftoptions, (
          SELECT array_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull ORDER BY a.attnum)
          FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS shape
        INTO current
        FROM pg_class c LEFT JOIN pg_foreign_table t ON t.ftrelid = c.oid
        WHERE c.relnamespace = target::regnamespace AND c.relname = found.relname;
        IF current.oid IS NOT NULL THEN
          CONTINUE WHEN current.ftserver IS DISTINCT FROM source;
          CONTINUE WHEN current.shape IS NOT DISTINCT FROM found.shape
            AND current.ftoptions IS NOT DISTINCT FROM found.ftoptions;
          EXECUTE format('DROP FOREIGN TABLE %I.%I', target, found.relname);
        END IF;
        EXECUTE format('ALTER FOREIGN TABLE %I.%I SET SCHEMA %I', staging, found.relname, target);
      END LOOP;
      FOR found IN
        SELECT c.relname FROM pg_class c JOIN pg_foreign_table t ON t.ftrelid = c.oid
        WHERE c.relnamespace = target::regnamespace AND t.ftserver = source AND c.relname <> ALL (names)
      LOOP
        EXECUTE format('DROP FOREIGN TABLE %I.%I', target, found.relname);
      END LOOP;
      EXECUTE format('DROP SCHEMA %I CASCADE', staging);
    END $socket$;
    ${foreignSchemaGrants(schema)}`
}

const countTables = async (schema: string, server: string) =>
  (
    await project<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_foreign_table t
       JOIN pg_class c ON c.oid = t.ftrelid JOIN pg_foreign_server s ON s.oid = t.ftserver
       WHERE s.srvname = $1 AND c.relnamespace = to_regnamespace(quote_ident($2))`,
      [server, schema]
    )
  )[0]?.count ?? 0

export const listMySQLConnectors = (ref: string) =>
  records<MySQLConnector>(
    `SELECT ${COLUMNS} FROM _socket_metadata.remote_mysql_servers WHERE project_ref = $1 ORDER BY id DESC`,
    [ref]
  )

type StoredConnector = MySQLConnector & { password: string }

async function connectorOf(ref: string, id: number): Promise<StoredConnector> {
  const [row] = await records<StoredConnector>(
    `SELECT ${COLUMNS}, password FROM _socket_metadata.remote_mysql_servers WHERE id = $1 AND project_ref = $2`,
    [id, ref]
  )
  if (!row) throw new SettingsError('This connection does not exist', 404)
  return row
}

/** Looks whether the address works and how many tables it has. Leaves nothing behind. */
export async function testMySQLConnector(body: Record<string, unknown>) {
  const address = parseAddress(body)
  await prepareDatabase()
  await assertReachable(address)
  const mark = `socket_test_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const secret = await putSecret(mark, connectionUrl(address))
  try {
    // Always ends in an error, which takes back everything it made
    const { error } = await executeProjectSql({
      query: `
        DO $socket$
        DECLARE found int;
        BEGIN
          CREATE SERVER ${mark} FOREIGN DATA WRAPPER ${FDW} OPTIONS (conn_string_id ${quoteLiteral(secret)});
          CREATE SCHEMA ${mark};
          IMPORT FOREIGN SCHEMA ${quoteIdent(address.database_name)} FROM SERVER ${mark} INTO ${mark};
          SELECT count(*) INTO found FROM pg_class WHERE relnamespace = ${quoteLiteral(mark)}::regnamespace AND relkind = 'f';
          RAISE EXCEPTION 'socket_tables:%', found;
        END $socket$;`,
    })
    const found = /socket_tables:(\d+)/.exec(error?.message ?? '')
    if (!found) throw explain(error ?? new Error('The database gave no answer'), address)
    const tables = Number(found[1])
    return {
      success: true,
      tableCount: tables,
      message:
        tables === 0
          ? `Connected, but "${address.database_name}" has no tables that this user can see.`
          : `Connected. "${address.database_name}" has ${tables} ${tables === 1 ? 'table' : 'tables'}.`,
    }
  } finally {
    await dropSecret(mark).catch(() => {})
  }
}

export async function createMySQLConnector(
  ref: string,
  body: Record<string, unknown>
): Promise<MySQLConnector> {
  const address = parseAddress(body)
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 100) throw new SettingsError('Give it a name of 1 to 100 characters')
  const schema = typeof body.foreign_schema === 'string' ? body.foreign_schema.trim() : ''
  try {
    assertTargetSchema(schema)
  } catch {
    throw new SettingsError(
      'The schema name is made of lowercase letters, digits and underscores, and is not one that Socket uses'
    )
  }
  // Leaves room for what a sync adds to it
  if (schema.length > 48) throw new SettingsError('The schema name has at most 48 characters')

  await prepareDatabase()
  const [taken] = await project<{ found: boolean }>(
    `SELECT to_regnamespace(quote_ident($1)) IS NOT NULL AS found`,
    [schema]
  )
  if (taken?.found) {
    throw new SettingsError(
      `This project already has a schema "${schema}". Choose a new name: disconnecting takes the schema away again.`,
      409
    )
  }
  await assertReachable(address)

  const server = serverName(schema)
  const secret = await putSecret(secretName(schema), connectionUrl(address))
  try {
    await project(`
      CREATE SCHEMA ${quoteIdent(schema)};
      CREATE SERVER ${quoteIdent(server)} FOREIGN DATA WRAPPER ${FDW} OPTIONS (conn_string_id ${quoteLiteral(secret)});`)
    await project(syncSql(schema, server, address.database_name))
    const [row] = await records<MySQLConnector>(
      `INSERT INTO _socket_metadata.remote_mysql_servers (
         project_ref, name, host, port, database_name, username, password, foreign_schema, status,
         last_synced_at, last_attempt_at, sync_status, table_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', now(), now(), 'synced', $9)
       RETURNING ${COLUMNS}`,
      [
        ref,
        name,
        address.host,
        address.port,
        address.database_name,
        address.username,
        storeSecret(address.password, mysqlPurpose({ project_ref: ref, ...address })),
        schema,
        await countTables(schema, server),
      ]
    )
    return row
  } catch (error) {
    await project(`
      DROP SERVER IF EXISTS ${quoteIdent(server)} CASCADE;
      DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE;`).catch(() => {})
    await dropSecret(secretName(schema)).catch(() => {})
    throw explain(error, address)
  }
}

/** Looks for new, changed and removed tables. Also puts everything back after a restore. */
export async function syncMySQLConnector(ref: string, id: number) {
  const row = await connectorOf(ref, id)
  const { foreign_schema: schema } = row
  const server = serverName(schema)
  try {
    const password = readSecret(row.password, mysqlPurpose(row))
    if (password === undefined) {
      throw new SettingsError('The saved password of this connection cannot be read. Add it again.')
    }
    const address = { ...row, password }
    await prepareDatabase()
    await assertReachable(address)
    const secret = await putSecret(secretName(schema), connectionUrl(address))
    await project(`
      CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)};
      DO $socket$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_foreign_server WHERE srvname = ${quoteLiteral(server)}) THEN
          CREATE SERVER ${quoteIdent(server)} FOREIGN DATA WRAPPER ${FDW} OPTIONS (conn_string_id ${quoteLiteral(secret)});
        ELSE
          ALTER SERVER ${quoteIdent(server)} OPTIONS (SET conn_string_id ${quoteLiteral(secret)});
        END IF;
      END $socket$;`)
    await project(syncSql(schema, server, row.database_name))
    const tables = await countTables(schema, server)
    await records(
      `UPDATE _socket_metadata.remote_mysql_servers
       SET sync_status = 'synced', last_error = NULL, last_synced_at = now(), last_attempt_at = now(), table_count = $2
       WHERE id = $1`,
      [id, tables]
    )
    return { success: true, table_count: tables }
  } catch (cause) {
    const error = explain(cause, row)
    await records(
      `UPDATE _socket_metadata.remote_mysql_servers
       SET sync_status = 'error', last_error = $2, last_attempt_at = now() WHERE id = $1`,
      [id, error.message.slice(0, 500)]
    ).catch(() => {})
    throw error
  }
}

export async function updateMySQLConnector(
  ref: string,
  id: number,
  input: { auto_sync_enabled?: unknown; sync_interval_mins?: unknown }
) {
  const { auto_sync_enabled: on, sync_interval_mins: every } = input
  if (on !== undefined && typeof on !== 'boolean') {
    throw new SettingsError('auto_sync_enabled must be true or false')
  }
  if (
    every !== undefined &&
    (!Number.isInteger(every) ||
      (every as number) < SYNC_INTERVALS.min ||
      (every as number) > SYNC_INTERVALS.max)
  ) {
    throw new SettingsError(
      `The time between two looks is ${SYNC_INTERVALS.min} to ${SYNC_INTERVALS.max} minutes`
    )
  }
  await connectorOf(ref, id)
  await records(
    `UPDATE _socket_metadata.remote_mysql_servers
     SET auto_sync_enabled = COALESCE($2, auto_sync_enabled),
         sync_interval_mins = COALESCE($3::integer, sync_interval_mins)
     WHERE id = $1`,
    [id, on ?? null, every ?? null]
  )
}

/** Takes the live tables away again. Nothing changes in MySQL. */
export async function deleteMySQLConnector(ref: string, id: number) {
  const { foreign_schema: schema } = await connectorOf(ref, id)
  await project(`DROP SERVER IF EXISTS ${quoteIdent(serverName(schema))} CASCADE;`)
  // Only when nothing else was put into it
  await project(`
    DO $socket$ BEGIN
      DROP SCHEMA IF EXISTS ${quoteIdent(schema)};
    EXCEPTION WHEN dependent_objects_still_exist THEN NULL;
    END $socket$;`)
  await dropSecret(secretName(schema)).catch(() => {})
  await records(`DELETE FROM _socket_metadata.remote_mysql_servers WHERE id = $1`, [id])
}

export async function listMySQLTables(ref: string, id: number): Promise<MySQLTable[]> {
  const { foreign_schema: schema } = await connectorOf(ref, id)
  return project<MySQLTable>(
    `SELECT c.relname AS table_name, count(a.attnum)::int AS column_count,
       coalesce(jsonb_agg(jsonb_build_object(
         'column_name', a.attname,
         'data_type', format_type(a.atttypid, a.atttypmod),
         'is_nullable', CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END) ORDER BY a.attnum)
         FILTER (WHERE a.attnum IS NOT NULL), '[]') AS columns
     FROM pg_foreign_table t
     JOIN pg_foreign_server s ON s.oid = t.ftserver
     JOIN pg_class c ON c.oid = t.ftrelid
     LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE s.srvname = $1 AND c.relnamespace = to_regnamespace(quote_ident($2))
     GROUP BY c.relname ORDER BY c.relname`,
    [serverName(schema), schema]
  )
}

/** The first rows of a remote table, read now. */
export async function readMySQLTable(ref: string, id: number, table: string) {
  const { foreign_schema: schema, ...row } = await connectorOf(ref, id)
  const known = (await listMySQLTables(ref, id)).find(({ table_name }) => table_name === table)
  if (!known) throw new SettingsError('This table does not exist', 404)
  try {
    const rows = await project<Record<string, unknown>>(
      `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)} LIMIT 50`
    )
    return {
      columns: known.columns.map(({ column_name }) => column_name),
      rows,
    }
  } catch (error) {
    throw explain(error, row)
  }
}

const syncing = new Set<number>()

/** Started every minute: the connections whose time has come look for new tables. */
export async function runMySQLSyncsIfDue() {
  const due = await records<{ id: number; project_ref: string }>(`
    SELECT id, project_ref FROM _socket_metadata.remote_mysql_servers
    WHERE auto_sync_enabled
      AND coalesce(last_attempt_at, last_synced_at, 'epoch') + make_interval(mins => sync_interval_mins) <= now()`)
  await Promise.all(
    due
      .filter(({ id }) => !syncing.has(id))
      .map(async ({ id, project_ref: ref }) => {
        syncing.add(id)
        try {
          const stack = await getProjectStack(ref)
          if (isProjectStackPaused(ref)) return
          await runWithProjectStack(stack, () => syncMySQLConnector(ref, id))
        } catch {
          // The reason is kept with the connection, where its page shows it
        } finally {
          syncing.delete(id)
        }
      })
  )
}
