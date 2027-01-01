// What a query of Project Copilot may read, decided by Postgres from where a value comes from.
//
// Columns that hold secrets by their name, and those that an administrator keeps from Copilot, stay
// out of what goes to a model, whatever a query calls them: under another name, inside a row or a JSON object, joined, compared or sorted by.
// So the query runs as a login of its own that has no right to those columns, and Postgres
// refuses. That login has rights only while a query runs, and only to the tables it names.
//
// Two things run with the rights of somebody else, so the login alone does not stop them: views
// and functions of the project. Which ones a query uses is asked of Postgres as well, which
// writes that down for a view. The view is made for a moment and never kept.

import { POSTGRES_USER_READ_ONLY } from '../constants'
import { closedSchemaSql, closedTableSql } from '../read-scope-shared'
import { currentStack } from '../project-stack'
import { executeQuery } from '../query'
import { assertReadOnlyAccess } from '../read-only-access'
import { PgMetaDatabaseError } from '../types'
import { CopilotError } from './copilot-error'
import { SECRET_COLUMN } from './safe-text'
import type { KeptColumn } from './store'

// The read-only connection that inspects the query is scoped to the project's own data, so a query
// that reads a closed table is refused by Postgres while it is being inspected, before the closed
// relation can be named. Turn that into Copilot's own refusal rather than a raw database error.
const isReadRefused = (error: unknown) =>
  error instanceof PgMetaDatabaseError && error.code === '42501'

export const READER = 'socket_copilot_reader'
const SEARCH_PATH = 'public,extensions'

/**
 * Schemas of Postgres' extensions, of Socket and of its services that no query may read, and the
 * tables of the services that hold nothing but sessions and secrets. The lists live in
 * read-scope-shared so the read-only database logins close exactly the same things.
 */
const CLOSED_SCHEMA = closedSchemaSql('n.nspname')
const CLOSED_TABLE = closedTableSql('n.nspname', 'c.relname')

/**
 * What may be read of Postgres' own tables. The rest is closed: definitions, statistics, settings
 * and running queries hold values that people wrote into them, such as the key a webhook sends.
 * What a definition says comes from the other tools, without such values where that is possible.
 */
const OPEN_CATALOG = `(n.nspname || '.' || c.relname IN ('pg_catalog.pg_class', 'pg_catalog.pg_namespace',
  'pg_catalog.pg_type', 'pg_catalog.pg_enum', 'pg_catalog.pg_extension', 'pg_catalog.pg_available_extensions',
  'pg_catalog.pg_database', 'pg_catalog.pg_inherits', 'pg_catalog.pg_tables', 'pg_catalog.pg_sequences',
  'pg_catalog.pg_locks', 'pg_catalog.pg_stat_database', 'pg_catalog.pg_stat_all_tables',
  'pg_catalog.pg_stat_user_tables', 'pg_catalog.pg_stat_all_indexes', 'pg_catalog.pg_stat_user_indexes',
  'pg_catalog.pg_statio_all_tables', 'pg_catalog.pg_statio_user_tables', 'pg_catalog.pg_timezone_names',
  'pg_catalog.pg_timezone_abbrevs', 'information_schema.schemata', 'information_schema.tables',
  'information_schema.table_constraints', 'information_schema.key_column_usage',
  'information_schema.constraint_column_usage', 'information_schema.referential_constraints'))`
const SYSTEM_SCHEMA = `(n.nspname IN ('pg_catalog', 'information_schema') OR n.nspname LIKE 'pg\\_toast%')`

/** Extensions whose functions only work with the values they are given */
const EXTENSIONS = `'btree_gin', 'btree_gist', 'citext', 'cube', 'earthdistance', 'fuzzystrmatch', 'hstore',
  'intarray', 'isn', 'ltree', 'pg_trgm', 'pgcrypto', 'postgis', 'unaccent', 'uuid-ossp', 'vector'`
/**
 * Functions of Postgres that change nothing by themselves and are still no use for a read: they
 * read whole tables or settings. Every function that changes something, waits, reads a file or
 * runs a text as SQL is volatile, and those are closed but for the ones named here.
 */
const CLOSED_FUNCTIONS = `'current_setting', 'table_to_xml', 'table_to_xmlschema', 'table_to_xml_and_xmlschema',
  'schema_to_xml', 'schema_to_xmlschema', 'schema_to_xml_and_xmlschema', 'database_to_xml',
  'database_to_xmlschema', 'database_to_xml_and_xmlschema'`
/** They give the text of a definition, a setting or a running query, like the tables above */
const CLOSED_FAMILIES = `'^pg_(get|show|stat_get)_'`
const OPEN_OF_THEM = `'pg_get_userbyid', 'pg_get_serial_sequence', 'pg_get_function_identity_arguments',
  'pg_get_function_result', 'pg_get_keywords'`
const OPEN_VOLATILE = `'random', 'clock_timestamp', 'timeofday', 'gen_random_uuid', 'uuid_generate_v4'`

const SECRET = SECRET_COLUMN.source.replaceAll("'", "''")

/** Any text as a value in SQL, also inside the text of a DO block */
const value = (text: string) =>
  `convert_from(decode('${Buffer.from(text, 'utf8').toString('hex')}', 'hex'), 'UTF8')`

/** The column `a` of the relation `c` in the schema `n`, by its names */
const named = ({ schema, table, column }: KeptColumn) =>
  `(n.nspname = ${value(schema)} AND c.relname = ${value(table)} AND a.attname = ${value(column)})`

/**
 * The columns that an administrator keeps from Copilot, and every column that holds the same
 * values: the one of a partition or of the table it belongs to, and those that Postgres
 * computes from one that is kept or that has the name of a secret.
 */
const keptColumns = (kept: KeptColumn[]) => `
  WITH RECURSIVE kept (relation, col, name) AS (
    SELECT a.attrelid, a.attnum, a.attname FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE a.attnum > 0 AND NOT a.attisdropped AND (${[
      `(a.attname ~* '${SECRET}' AND a.attrelid IN
        (SELECT g.attrelid FROM pg_catalog.pg_attribute g WHERE g.attgenerated <> ''))`,
      ...kept.map(named),
    ].join('\n      OR ')})
    UNION
    SELECT same.relation, same.col, same.name FROM kept CROSS JOIN LATERAL (
      SELECT a.attrelid AS relation, a.attnum AS col, a.attname AS name FROM pg_catalog.pg_inherits i
        JOIN pg_catalog.pg_attribute a ON a.attname = kept.name AND a.attnum > 0 AND NOT a.attisdropped
          AND a.attrelid = CASE WHEN i.inhrelid = kept.relation THEN i.inhparent ELSE i.inhrelid END
      WHERE kept.relation IN (i.inhrelid, i.inhparent)
      UNION ALL
      SELECT a.attrelid, a.attnum, a.attname FROM pg_catalog.pg_depend d
        JOIN pg_catalog.pg_attrdef f ON f.oid = d.objid
        JOIN pg_catalog.pg_attribute a ON a.attrelid = f.adrelid AND a.attnum = f.adnum AND a.attgenerated <> ''
      WHERE d.classid = 'pg_catalog.pg_attrdef'::regclass AND d.refclassid = 'pg_catalog.pg_class'::regclass
        AND d.refobjid = kept.relation AND d.refobjsubid = kept.col
    ) AS same
  )
  SELECT relation, col FROM kept`

/** Whether the column `a` is kept from Copilot: by its name, or by an administrator */
const isKept = (kept: KeptColumn[]) =>
  `(a.attname ~* '${SECRET}' OR (a.attrelid, a.attnum) IN (${keptColumns(kept)}))`

/** Which columns on the list of an administrator are not there, as numbers of the list */
const missing = (kept: KeptColumn[]) => `
  SELECT w.number FROM (VALUES ${[
    '(-1, true)',
    ...kept.map(
      (column, index) => `(${index}, EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE a.attnum > 0 AND NOT a.attisdropped AND ${named(column)}))`
    ),
  ].join(', ')}) AS w (number, there)
  WHERE NOT w.there`

const ofExtension = (classid: string, objid: string) => `EXISTS (
  SELECT 1 FROM pg_catalog.pg_depend e JOIN pg_catalog.pg_extension x ON x.oid = e.refobjid
  WHERE e.classid = '${classid}'::regclass AND e.objid = ${objid} AND e.deptype = 'e'
    AND e.refclassid = 'pg_catalog.pg_extension'::regclass AND x.extname IN (${EXTENSIONS}))`

/**
 * Per view, from the rules in `rules (view, rule, action)`: names of functions and operators it
 * uses that are not open.
 */
const CLOSED_CALLS = `
  SELECT r.view, p.proname::text AS name FROM rules r
    CROSS JOIN LATERAL regexp_matches(r.action, ':(?:funcid|aggfnoid|winfnoid) (\\d+)', 'g') AS f(id)
    JOIN pg_catalog.pg_proc p ON p.oid = f.id[1]::oid
  WHERE NOT (p.pronamespace = 'pg_catalog'::regnamespace OR ${ofExtension('pg_catalog.pg_proc', 'p.oid')})
     OR (p.provolatile = 'v' AND p.proname NOT IN (${OPEN_VOLATILE}))
     OR p.proname IN (${CLOSED_FUNCTIONS})
     OR (p.proname ~ ${CLOSED_FAMILIES} AND p.proname NOT IN (${OPEN_OF_THEM}))
  UNION
  SELECT r.view, d.refobjid::regoperator::text FROM rules r
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.rule
      AND d.refclassid = 'pg_catalog.pg_operator'::regclass
  WHERE NOT ${ofExtension('pg_catalog.pg_operator', 'd.refobjid')}
  UNION
  SELECT r.view, p.proname::text FROM rules r
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.rule
      AND d.refclassid = 'pg_catalog.pg_proc'::regclass
    JOIN pg_catalog.pg_proc p ON p.oid = d.refobjid
  WHERE p.pronamespace <> 'pg_catalog'::regnamespace AND NOT ${ofExtension('pg_catalog.pg_proc', 'p.oid')}
  UNION
  -- A type of the project whose rule calls a function of the project
  SELECT r.view, t.typname::text FROM rules r
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.rule
      AND d.refclassid = 'pg_catalog.pg_type'::regclass
    JOIN pg_catalog.pg_type t ON t.oid = d.refobjid AND t.typtype = 'd'
    JOIN pg_catalog.pg_constraint k ON k.contypid = t.oid
    JOIN pg_catalog.pg_depend f ON f.classid = 'pg_catalog.pg_constraint'::regclass AND f.objid = k.oid
      AND f.refclassid = 'pg_catalog.pg_proc'::regclass
  WHERE NOT ${ofExtension('pg_catalog.pg_proc', 'f.refobjid')}`

/** What each view in `rules` reads: a relation, and a column of it or 0 */
const READS = `
  SELECT DISTINCT r.view, d.refobjid AS relation, d.refobjsubid AS col FROM rules r
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.rule
      AND d.refclassid = 'pg_catalog.pg_class'::regclass
  WHERE d.refobjid <> r.view`

/**
 * Tables of Postgres itself that each view in `rules` reads and that are not open. Postgres does not
 * write these down as something a view depends on, so they come from the view's own text.
 */
const CLOSED_CATALOG = `
  SELECT DISTINCT r.view, n.nspname || '.' || c.relname AS name FROM rules r
    CROSS JOIN LATERAL regexp_matches(r.action, ':relid (\\d+)', 'g') AS f(id)
    JOIN pg_catalog.pg_class c ON c.oid = f.id[1]::oid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE ${SYSTEM_SCHEMA} AND NOT ${OPEN_CATALOG}`

const CHECKED = 'socket_copilot_check'

/** Everything one query uses, as the view made from it says */
const LOOK = (kept: KeptColumn[]) => `
  WITH RECURSIVE reached (relation) AS (
    SELECT 'pg_temp.${CHECKED}'::regclass::oid
    UNION
    SELECT d.refobjid FROM reached
      JOIN pg_catalog.pg_rewrite w ON w.ev_class = reached.relation
      JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = w.oid
        AND d.refclassid = 'pg_catalog.pg_class'::regclass
  ), rules AS MATERIALIZED (
    SELECT w.ev_class AS view, w.oid AS rule, w.ev_action::text AS action
    FROM pg_catalog.pg_rewrite w JOIN reached ON reached.relation = w.ev_class
  ), calls AS (${CLOSED_CALLS}
  ), catalog AS (${CLOSED_CATALOG}
  ), reads AS (${READS}
  ), secrets AS (
    SELECT a.attrelid AS relation, a.attnum AS col, a.attname::text AS name
    FROM pg_catalog.pg_attribute a JOIN reached ON reached.relation = a.attrelid
    WHERE a.attnum > 0 AND NOT a.attisdropped AND ${isKept(kept)}
  ), views AS (
    -- Views run as their owner. One is closed when it reads a secret, or a whole row with one,
    -- or calls something that is closed
    SELECT r.view, bool_or(
        EXISTS (SELECT 1 FROM calls WHERE calls.view = r.view)
        OR EXISTS (SELECT 1 FROM catalog WHERE catalog.view = r.view)
        OR EXISTS (SELECT 1 FROM reads JOIN secrets USING (relation)
                   WHERE reads.view = r.view AND (reads.col = secrets.col OR r.action ~ ':varattno 0 '))
        OR EXISTS (SELECT 1 FROM reads JOIN pg_catalog.pg_class c ON c.oid = reads.relation
                   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                   WHERE reads.view = r.view AND (${CLOSED_SCHEMA} OR ${CLOSED_TABLE}))
      ) AS closed
    FROM rules r JOIN pg_catalog.pg_class c ON c.oid = r.view
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE r.view <> 'pg_temp.${CHECKED}'::regclass AND NOT ${SYSTEM_SCHEMA} GROUP BY r.view
  ), closed (relation) AS (
    SELECT view FROM views WHERE closed
    UNION
    SELECT reads.view FROM closed JOIN reads ON reads.relation = closed.relation
  )
  SELECT
    (SELECT coalesce(json_agg(name ORDER BY name), '[]') FROM calls WHERE view = 'pg_temp.${CHECKED}'::regclass) AS calls,
    (SELECT coalesce(json_agg(name ORDER BY name), '[]') FROM catalog WHERE view = 'pg_temp.${CHECKED}'::regclass) AS catalog,
    (SELECT coalesce(json_agg(number ORDER BY number), '[]') FROM (${missing(kept)}) AS gone) AS missing,
    (SELECT coalesce(json_agg(json_build_object(
        'oid', c.oid::text, 'schema', n.nspname, 'name', c.relname,
        'direct', EXISTS (SELECT 1 FROM reads WHERE view = 'pg_temp.${CHECKED}'::regclass AND relation = c.oid),
        'closed', ${CLOSED_SCHEMA} OR ${CLOSED_TABLE} OR c.oid IN (SELECT relation FROM closed),
        'asked', (SELECT coalesce(json_agg(s.name ORDER BY s.name), '[]') FROM secrets s
                  JOIN reads ON reads.relation = s.relation AND reads.col = s.col
                  WHERE s.relation = c.oid AND reads.view = 'pg_temp.${CHECKED}'::regclass),
        'secret', (SELECT coalesce(json_agg(s.name ORDER BY s.name), '[]') FROM secrets s WHERE s.relation = c.oid),
        'open', (SELECT coalesce(json_agg(a.attname ORDER BY a.attnum), '[]') FROM pg_catalog.pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                   AND NOT EXISTS (SELECT 1 FROM secrets s WHERE s.relation = a.attrelid AND s.col = a.attnum))
      ) ORDER BY n.nspname, c.relname), '[]')
     FROM reached JOIN pg_catalog.pg_class c ON c.oid = reached.relation
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid <> 'pg_temp.${CHECKED}'::regclass AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')) AS relations`

/**
 * Gives the login the right to these relations and nothing else, for one query. Columns are
 * picked here once more, so nothing that was found out before is taken on trust.
 */
const open = (oids: string[], kept: KeptColumn[]) => `
  DO $socket$
  DECLARE
    hash text := (SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname = 'supabase_read_only_user');
    config text[] := ARRAY['default_transaction_read_only=on', 'search_path=public, extensions', 'statement_timeout=15s'];
    item record;
  BEGIN
    SET LOCAL search_path = pg_catalog;
    IF EXISTS (${missing(kept)}) THEN
      RAISE EXCEPTION 'A column that is kept from Copilot was renamed or removed just now. Try again.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_authid WHERE rolname = '${READER}') THEN
      CREATE ROLE ${READER};
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_authid WHERE rolname = '${READER}' AND rolpassword = hash AND rolcanlogin
        AND rolbypassrls AND NOT (rolsuper OR rolinherit OR rolcreaterole OR rolcreatedb OR rolreplication)) THEN
      -- The same password as the other logins of the project, copied without knowing it
      EXECUTE format('ALTER ROLE ${READER} LOGIN BYPASSRLS NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD %L', hash);
    END IF;
    IF (SELECT rolconfig FROM pg_roles WHERE rolname = '${READER}') IS DISTINCT FROM config THEN
      ALTER ROLE ${READER} RESET ALL;
      ALTER ROLE ${READER} SET default_transaction_read_only = on;
      ALTER ROLE ${READER} SET search_path = ${SEARCH_PATH};
      ALTER ROLE ${READER} SET statement_timeout = '15s';
    END IF;
    FOR item IN SELECT pg_get_userbyid(roleid) AS name FROM pg_auth_members WHERE member = '${READER}'::regrole LOOP
      EXECUTE format('REVOKE %I FROM ${READER}', item.name);
    END LOOP;
    -- What a query that was cut off may have left
    DROP OWNED BY ${READER};

    FOR item IN SELECT DISTINCT extnamespace::regnamespace AS name FROM pg_extension WHERE extname IN (${EXTENSIONS}) LOOP
      EXECUTE format('GRANT USAGE ON SCHEMA %s TO ${READER}', item.name);
    END LOOP;
    FOR item IN
      SELECT c.oid, c.oid::regclass AS name, n.nspname AS schema,
             coalesce(array_agg(a.attnum) FILTER (WHERE a.kept), '{}') AS kept,
             string_agg(quote_ident(a.attname), ', ') FILTER (WHERE NOT a.kept) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN (SELECT a.attrelid, a.attnum, a.attname, ${isKept(kept)} AS kept FROM pg_attribute a
            WHERE a.attnum > 0 AND NOT a.attisdropped) AS a ON a.attrelid = c.oid
      WHERE c.oid IN (${oids.map(Number).join(', ') || 'NULL'}) AND NOT (${CLOSED_SCHEMA} OR ${CLOSED_TABLE})
      GROUP BY 1, 2, 3
    LOOP
      EXECUTE format('GRANT USAGE ON SCHEMA %I TO ${READER}', item.schema);
      IF item.kept = '{}' THEN
        EXECUTE format('GRANT SELECT ON %s TO ${READER}', item.name);
      ELSIF item.columns IS NOT NULL THEN
        EXECUTE format('GRANT SELECT (%s) ON %s TO ${READER}', item.columns, item.name);
      END IF;
      IF EXISTS (SELECT 1 FROM unnest(item.kept) AS k (attnum)
          WHERE has_column_privilege('${READER}', item.oid, k.attnum, 'SELECT')) THEN
        RAISE EXCEPTION 'Everybody (PUBLIC) may read the columns of % that are kept from Copilot, so Copilot cannot read it. Take that right away first.', item.name
          USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END
  $socket$`

const CLOSE = `DROP OWNED BY ${READER}`

type Relation = {
  oid: string
  schema: string
  name: string
  direct: boolean
  closed: boolean
  asked: string[]
  secret: string[]
  open: string[]
}
type Look = { calls: string[]; catalog: string[]; missing: number[]; relations: Relation[] }

export type LeftOut = { table: string; columns: string[] }

const refuse = (message: string) => new CopilotError(400, 'refused', message)
const list = (names: string[]) => names.join(', ')

/** What `query` uses. Nothing of it runs here, not even a function that Postgres calls early. */
async function lookAt(query: string, kept: KeptColumn[]): Promise<Look> {
  // With a parameter Postgres takes one statement only, so `query` cannot end this one and
  // begin another. After that the same text is safe inside the statements below.
  const asReadOnly = { login: POSTGRES_USER_READ_ONLY, searchPath: SEARCH_PATH }
  const single = await executeQuery({
    ...asReadOnly,
    query: `SELECT $1::int AS one FROM (\n${query}\n) AS asked LIMIT 0`,
    parameters: [1],
  })
  if (single.error) {
    if (isReadRefused(single.error)) {
      throw refuse(
        'This query reads a table or column that is closed to Copilot, which holds secrets or session data. Read other tables, and name the columns you need.'
      )
    }
    throw single.error
  }
  // Not committed: the view is gone when the connection ends
  const { data, error } = await executeQuery<Look>({
    ...asReadOnly,
    query: `BEGIN READ WRITE;
      CREATE TEMP VIEW ${CHECKED} AS SELECT 1 AS one FROM (\n${query}\n) AS asked;
      SET LOCAL search_path = pg_catalog;
      ${LOOK(kept)}`,
  })
  if (error) {
    if (isReadRefused(error)) {
      throw refuse(
        'This query reads a table or column that is closed to Copilot, which holds secrets or session data. Read other tables, and name the columns you need.'
      )
    }
    throw error
  }
  if (!data[0]) throw new Error('The database did not say what this query reads.')
  return data[0]
}

/** Refuses with words that the model can act on. Postgres would refuse the same without them. */
function check({ calls, catalog, missing, relations }: Look, kept: KeptColumn[]) {
  if (missing.length > 0) {
    // Renamed, it would no longer be kept. So nothing is read until somebody has looked.
    const gone = missing
      .map((number) => kept[number])
      .map((k) => `${k.schema}.${k.table}.${k.column}`)
    throw refuse(
      `No rows can be read now: ${list(gone)} is kept from you and is not there any more, so it may have another name. An administrator has to correct the list under Project Settings, Project Copilot. Say so.`
    )
  }
  if (calls.length > 0) {
    throw refuse(
      `Functions that are not a plain calculation cannot be used here: ${list(calls)}. Read the tables themselves.`
    )
  }
  if (catalog.length > 0) {
    throw refuse(
      `${list(catalog)}: closed to you, because definitions, settings and statistics of the database can hold secrets. Use the tools that describe tables and list objects.`
    )
  }
  for (const { schema, name, closed, direct, asked, open: columns } of relations) {
    if (!direct) continue
    const table = `${schema}.${name}`
    if (closed) {
      throw refuse(
        `${table} is closed to you: it holds secrets, or it is a view that reads one or runs a function of the project. Read other tables.`
      )
    }
    if (asked.length > 0) {
      throw refuse(
        `${table}: ${list(asked)} is kept from you because it may hold a secret, so you cannot read, compare or sort by that. Name the columns you need. These are open: ${list(columns)}`
      )
    }
  }
}

const turns = ((globalThis as any).__socketCopilotReads ??= new Map()) as Map<
  string,
  Promise<unknown>
>

/** One after the other in a project, because each has the rights of its own query only */
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const { ref } = currentStack()
  const turn = (turns.get(ref) ?? Promise.resolve()).then(run, run)
  const done = turn.catch(() => undefined)
  turns.set(ref, done)
  done.then(() => turns.get(ref) === done && turns.delete(ref))
  return turn
}

/** Runs one SELECT and gives at most `limit` rows, and what it could have read but for its name. */
export async function readWithoutSecrets(
  query: string,
  limit: number,
  kept: KeptColumn[]
): Promise<{ rows: Record<string, unknown>[]; leftOut: LeftOut[] }> {
  await assertReadOnlyAccess()
  const look = await lookAt(query, kept)
  check(look, kept)
  const wanted = look.relations.filter(({ closed }) => !closed)
  const leftOut = look.relations
    .filter(({ direct, secret }) => direct && secret.length > 0)
    .map(({ schema, name, secret }) => ({ table: `${schema}.${name}`, columns: secret }))

  return inTurn(async () => {
    const opened = await executeQuery({
      query: open(
        wanted.map(({ oid }) => oid),
        kept
      ),
    })
    if (opened.error) throw opened.error
    try {
      const { data, error } = await executeQuery<Record<string, unknown>>({
        query: `SELECT asked.* FROM (\n${query}\n) AS asked LIMIT $1`,
        parameters: [limit],
        login: READER,
        searchPath: SEARCH_PATH,
      })
      if (!error) return { rows: data, leftOut }
      if (leftOut.length > 0 && /^permission denied/.test(error.message)) {
        const open = look.relations.filter(({ direct, secret }) => direct && secret.length > 0)
        throw refuse(
          `A whole row cannot be read where a column is kept from you. Name the columns you need. These are open: ${open
            .map(({ schema, name, open }) => `${schema}.${name} (${list(open)})`)
            .join('; ')}`
        )
      }
      throw error
    } finally {
      await executeQuery({ query: CLOSE }).catch(() => undefined)
    }
  })
}

export type ColumnList = {
  tables: {
    schema: string
    name: string
    /** 'name': it has the name of a secret. 'list': an administrator put it there. 'same': it holds the values of such a column. */
    columns: { name: string; kept: 'name' | 'list' | 'same' | null }[]
  }[]
  /** On the list of an administrator, and not in the database */
  missing: KeptColumn[]
}

/** Every column of the project that a query could name, and which of them are kept from Copilot */
export async function listColumns(kept: KeptColumn[]): Promise<ColumnList> {
  const { data, error } = await executeQuery<{ tables: ColumnList['tables']; missing: number[] }>({
    query: `BEGIN;
      SET LOCAL search_path = pg_catalog;
      SELECT (SELECT coalesce(json_agg(json_build_object('schema', t.schema, 'name', t.name, 'columns', t.columns)
                ORDER BY t.schema, t.name), '[]')
        FROM (
          SELECT n.nspname AS schema, c.relname AS name, json_agg(json_build_object('name', a.attname, 'kept', CASE
              WHEN a.attname ~* '${SECRET}' THEN 'name'
              WHEN ${kept.length > 0 ? kept.map(named).join(' OR ') : 'false'} THEN 'list'
              WHEN (a.attrelid, a.attnum) IN (${keptColumns(kept)}) THEN 'same' END) ORDER BY a.attnum) AS columns
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT (${CLOSED_SCHEMA} OR ${CLOSED_TABLE})
            AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          GROUP BY c.oid, n.nspname, c.relname
        ) AS t) AS tables,
        (SELECT coalesce(json_agg(number ORDER BY number), '[]') FROM (${missing(kept)}) AS gone) AS missing;
      COMMIT`,
  })
  if (error) throw error
  if (!data[0]) throw new Error('The database did not say which columns there are.')
  return { tables: data[0].tables, missing: data[0].missing.map((number) => kept[number]) }
}
