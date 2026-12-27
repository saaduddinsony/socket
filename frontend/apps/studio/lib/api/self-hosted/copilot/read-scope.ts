// What a query of Project Copilot may read, decided by Postgres from where a value comes from.
//
// Columns that hold secrets by their name stay out of what goes to a model, whatever a query
// calls them: under another name, inside a row or a JSON object, joined, compared or sorted by.
// So the query runs as a login of its own that has no right to those columns, and Postgres
// refuses. That login has rights only while a query runs, and only to the tables it names.
//
// Two things run with the rights of somebody else, so the login alone does not stop them: views
// and functions of the project. Which ones a query uses is asked of Postgres as well, which
// writes that down for a view. The view is made for a moment and never kept.

import { POSTGRES_USER_READ_ONLY } from '../constants'
import { currentStack } from '../project-stack'
import { executeQuery } from '../query'
import { assertReadOnlyAccess } from '../read-only-access'
import { CopilotError } from './copilot-error'
import { SECRET_COLUMN } from './safe-text'

export const READER = 'socket_copilot_reader'
const SEARCH_PATH = 'public,extensions'

/** Schemas of Postgres' extensions, of Socket and of its services that no query may read */
const CLOSED_SCHEMA = `(n.nspname ~ '^_' OR n.nspname IN ('vault', 'pgsodium', 'pgsodium_masks', 'cron', 'net',
  'supabase_functions', 'supabase_migrations', 'pgbouncer', 'storage_vectors', 'storage_catalog'))`
/** Tables of the services that hold nothing but sessions and secrets */
const CLOSED_TABLE = `(n.nspname || '.' || c.relname IN ('ai.ai_provider_keys', 'auth.refresh_tokens',
  'auth.one_time_tokens', 'auth.flow_state', 'auth.mfa_factors', 'auth.mfa_challenges', 'auth.sessions',
  'auth.oauth_authorizations', 'auth.oauth_client_states'))`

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
const OPEN_VOLATILE = `'random', 'clock_timestamp', 'timeofday', 'gen_random_uuid', 'uuid_generate_v4'`

const SECRET = SECRET_COLUMN.source.replaceAll("'", "''")

/** Whether the column `a` holds a secret, going by its name */
const isSecret = `(a.attname ~* '${SECRET}')`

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

const CHECKED = 'socket_copilot_check'

/** Everything one query uses, as the view made from it says */
const LOOK = `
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
  ), reads AS (${READS}
  ), secrets AS (
    SELECT a.attrelid AS relation, a.attnum AS col, a.attname::text AS name
    FROM pg_catalog.pg_attribute a JOIN reached ON reached.relation = a.attrelid
    WHERE a.attnum > 0 AND NOT a.attisdropped AND ${isSecret}
  ), views AS (
    -- Views run as their owner. One is closed when it reads a secret, or a whole row with one,
    -- or calls something that is closed
    SELECT r.view, bool_or(
        EXISTS (SELECT 1 FROM calls WHERE calls.view = r.view)
        OR EXISTS (SELECT 1 FROM reads JOIN secrets USING (relation)
                   WHERE reads.view = r.view AND (reads.col = secrets.col OR r.action ~ ':varattno 0 '))
        OR EXISTS (SELECT 1 FROM reads JOIN pg_catalog.pg_class c ON c.oid = reads.relation
                   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                   WHERE reads.view = r.view AND (${CLOSED_SCHEMA} OR ${CLOSED_TABLE}))
      ) AS closed
    FROM rules r WHERE r.view <> 'pg_temp.${CHECKED}'::regclass GROUP BY r.view
  ), closed (relation) AS (
    SELECT view FROM views WHERE closed
    UNION
    SELECT reads.view FROM closed JOIN reads ON reads.relation = closed.relation
  )
  SELECT
    (SELECT coalesce(json_agg(name ORDER BY name), '[]') FROM calls WHERE view = 'pg_temp.${CHECKED}'::regclass) AS calls,
    (SELECT coalesce(json_agg(json_build_object(
        'oid', c.oid::text, 'schema', n.nspname, 'name', c.relname,
        'direct', EXISTS (SELECT 1 FROM reads WHERE view = 'pg_temp.${CHECKED}'::regclass AND relation = c.oid),
        'closed', ${CLOSED_SCHEMA} OR ${CLOSED_TABLE} OR c.oid IN (SELECT relation FROM closed),
        'asked', (SELECT coalesce(json_agg(s.name ORDER BY s.name), '[]') FROM secrets s
                  JOIN reads ON reads.relation = s.relation AND reads.col = s.col
                  WHERE s.relation = c.oid AND reads.view = 'pg_temp.${CHECKED}'::regclass),
        'secret', (SELECT coalesce(json_agg(s.name ORDER BY s.name), '[]') FROM secrets s WHERE s.relation = c.oid),
        'open', (SELECT coalesce(json_agg(a.attname ORDER BY a.attnum), '[]') FROM pg_catalog.pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND NOT ${isSecret})
      ) ORDER BY n.nspname, c.relname), '[]')
     FROM reached JOIN pg_catalog.pg_class c ON c.oid = reached.relation
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid <> 'pg_temp.${CHECKED}'::regclass AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')) AS relations`

/**
 * Gives the login the right to these relations and nothing else, for one query. Columns are
 * picked here once more, so nothing that was found out before is taken on trust.
 */
const open = (oids: string[]) => `
  DO $socket$
  DECLARE
    hash text := (SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname = 'supabase_read_only_user');
    config text[] := ARRAY['default_transaction_read_only=on', 'search_path=public, extensions', 'statement_timeout=15s'];
    item record;
  BEGIN
    SET LOCAL search_path = pg_catalog;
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
      SELECT c.oid, c.oid::regclass AS name, n.nspname AS schema, bool_or(${isSecret}) AS partly,
             string_agg(quote_ident(a.attname), ', ') FILTER (WHERE NOT ${isSecret}) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.oid IN (${oids.map(Number).join(', ') || 'NULL'}) AND NOT (${CLOSED_SCHEMA} OR ${CLOSED_TABLE})
      GROUP BY 1, 2, 3
    LOOP
      EXECUTE format('GRANT USAGE ON SCHEMA %I TO ${READER}', item.schema);
      IF NOT item.partly THEN
        EXECUTE format('GRANT SELECT ON %s TO ${READER}', item.name);
      ELSIF item.columns IS NOT NULL THEN
        EXECUTE format('GRANT SELECT (%s) ON %s TO ${READER}', item.columns, item.name);
      END IF;
      IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = item.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND ${isSecret} AND has_column_privilege('${READER}', item.oid, a.attnum, 'SELECT')) THEN
        RAISE EXCEPTION 'Everybody (PUBLIC) may read the secrets in %, so Copilot cannot read it. Take that right away first.', item.name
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
type Look = { calls: string[]; relations: Relation[] }

export type LeftOut = { table: string; columns: string[] }

const refuse = (message: string) => new CopilotError(400, 'refused', message)
const list = (names: string[]) => names.join(', ')

/** What `query` uses. Nothing of it runs here, not even a function that Postgres calls early. */
async function lookAt(query: string): Promise<Look> {
  // With a parameter Postgres takes one statement only, so `query` cannot end this one and
  // begin another. After that the same text is safe inside the statements below.
  const asReadOnly = { login: POSTGRES_USER_READ_ONLY, searchPath: SEARCH_PATH }
  const single = await executeQuery({
    ...asReadOnly,
    query: `SELECT $1::int AS one FROM (\n${query}\n) AS asked LIMIT 0`,
    parameters: [1],
  })
  if (single.error) throw single.error
  // Not committed: the view is gone when the connection ends
  const { data, error } = await executeQuery<Look>({
    ...asReadOnly,
    query: `BEGIN READ WRITE;
      CREATE TEMP VIEW ${CHECKED} AS SELECT 1 AS one FROM (\n${query}\n) AS asked;
      SET LOCAL search_path = pg_catalog;
      ${LOOK}`,
  })
  if (error) throw error
  if (!data[0]) throw new Error('The database did not say what this query reads.')
  return data[0]
}

/** Refuses with words that the model can act on. Postgres would refuse the same without them. */
function check({ calls, relations }: Look) {
  if (calls.length > 0) {
    throw refuse(
      `Functions that are not a plain calculation cannot be used here: ${list(calls)}. Read the tables themselves.`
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
        `${table}: ${list(asked)} may hold secrets, going by the name, so you cannot read, compare or sort by that. Name the columns you need. These are open: ${list(columns)}`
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
  limit: number
): Promise<{ rows: Record<string, unknown>[]; leftOut: LeftOut[] }> {
  await assertReadOnlyAccess()
  const look = await lookAt(query)
  check(look)
  const wanted = look.relations.filter(({ closed }) => !closed)
  const leftOut = look.relations
    .filter(({ direct, secret }) => direct && secret.length > 0)
    .map(({ schema, name, secret }) => ({ table: `${schema}.${name}`, columns: secret }))

  return inTurn(async () => {
    const opened = await executeQuery({ query: open(wanted.map(({ oid }) => oid)) })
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
          `A whole row cannot be read where a column may hold a secret. Name the columns you need. These are open: ${open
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
