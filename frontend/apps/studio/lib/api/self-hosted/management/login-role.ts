// Short-lived database logins for `supabase db push`, `db pull` and `db diff`.
//
// The CLI asks the management API for a login instead of asking the user for the database
// password. Socket creates a role that expires after an hour and remembers which token asked,
// so that revoking the token also ends the logins made with it.

import crypto from 'node:crypto'

import { getProjectStack, getSocketProjects } from '../metadata'
import { hasOwnStack, ownStackRef, runWithProjectStack } from '../project-stack'
import { executeQuery } from '../query'
import {
  closedColumnSql,
  closedSchemaSqlForLogins,
  closedTableSqlForLogins,
  columnRestrictedSql,
  harmlessPublicSchemaSql,
  TAINTED_VIEWS_CTE,
  ENSURE_READ_GROUP,
  READ_GROUP,
  SENDERS_GROUP,
  ownRoleSql,
} from '../read-scope-shared'
import { assertReadOnlyAccess } from '../read-only-access'

export { READ_GROUP } from '../read-scope-shared'

export const LOGIN_ROLE_TTL_SECONDS = 3600

// A fixed key so that only one session refreshes the group's grants at a time; transaction-scoped,
// released when the statement batch ends.
const REFRESH_LOCK = 4773

// Retries a write that lost a race with concurrent DDL or another refresh. Postgres raises
// "tuple concurrently updated" (and, rarely, a deadlock) when two sessions touch a catalog row at
// once; the work is idempotent, so trying again settles it.
async function withConcurrencyRetry<T>(run: () => Promise<T>, attempts = 6): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await run()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/tuple concurrently (updated|deleted)|deadlock detected/i.test(message)) throw error
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
  throw lastError
}

// The CLI recognises its temporary logins by this prefix and switches to "postgres" after
// connecting, so that what a migration creates belongs to postgres and not to the login.
const PREFIX = 'cli_login_'
const marker = (tokenId: number) => `socket access token ${tokenId}`

/**
 * Who asks for SQL that only reads: an access token, an app somebody signed in to, a key, or a
 * Developer running a notebook cell.
 */
export type Caller = { token: number } | { app: number | string } | 'key' | 'notebook'

export const callerMarker = (caller: Caller) => {
  if (caller === 'key') return 'socket key'
  if (caller === 'notebook') return 'socket notebook'
  return 'token' in caller ? marker(Number(caller.token)) : `socket app ${Number(caller.app)}`
}

// Supabase's Postgres loads a library into every session that lets a login add extensions and
// more, whatever its rights are. A login that only reads goes without it. Only a superuser can
// set this for a login, and the login cannot take it back. The value has to name a library, and
// this one is part of the server already.
const ONLY_READS = (role: string) => `
      ALTER ROLE ${role} SET default_transaction_read_only = on;
      ALTER ROLE ${role} SET session_preload_libraries = 'plpgsql';`

// Brings the group's read grants up to date by explicit SELECT grants on the group role, so the
// group reads only the open schemas and their tables, views and sequences (the project's own data
// plus auth and storage) and nothing else. It grants only what is missing, so after the first pass a
// refresh writes nothing and does not churn catalog rows; a non-blocking advisory lock lets one
// session refresh at a time while the others go on rather than wait, and a short lock_timeout bounds
// every object lock. The closed schemas get no USAGE, and the closed tables are skipped and then
// revoked outright, so a later broad grant cannot reopen them. Runs as the read-write role, a
// superuser, so the grants reach auth and storage, which Socket does not own. A table made by another
// role after this refresh is picked up at the next login or the one refresh-and-retry when a read is
// refused for it. Each object's grants sit in their own block that swallows
// undefined_table/undefined_object/invalid_schema_name, so a table or schema dropped or renamed by
// concurrent DDL between the scan and the grant is skipped, not fatal.
// The grant refresh. `wait` decides what happens when another session already holds the refresh
// lock (it is refreshing): with wait=false the caller only needs the group usable, so it goes on at
// once IF the group already grants something and otherwise waits for that session to fill it; with
// wait=true a read has just been refused, so it always waits for that session and then re-runs the
// grants. Either wait is bounded by lock_timeout, so a login never hangs: if the lock does not come
// free in a few seconds the refresh returns and the caller retries the read.
// The roles that keep the net/cron privileges by name when PUBLIC's are taken away: the net/cron
// group, which holds them so its members keep the access, and Socket's and Supabase's own roles,
// which exist on every image and in every backup. A role the owner made is not here; it keeps the
// access through membership of the group instead (see syncSendersGroupMembersSql), so it can still
// be dropped and a backup that names it does not fail to restore elsewhere. The read group and its
// short-lived logins, and the Copilot reader, are read-only and never keep net/cron.
const PRESERVED_ROLES_SQL = `SELECT rolname FROM pg_catalog.pg_roles
  WHERE ${ownRoleSql('rolname')}
    AND rolname <> '${READ_GROUP}' AND rolname NOT LIKE 'cli\\_login\\_%'
    AND rolname <> 'socket_copilot_reader'`

// pg_net and pg_cron grant their schema, tables and functions to PUBLIC, which reaches every role, so the
// closed USAGE alone would not keep a read-only login out of them. Mirror onto each preserved role
// (the net/cron group and Socket's and Supabase's own roles) EXACTLY the privileges PUBLIC effectively
// holds here, read through `coalesce(acl, acldefault(...))` so a NULL acl is read as its default (which
// still grants PUBLIC EXECUTE on a function, the trap, and nothing on a table or schema); then take
// PUBLIC's rights away. The group holds the privileges so the owner's roles keep the access through
// membership of it rather than by name, which leaves them droppable and a backup of them restorable;
// Socket's and Supabase's own roles, which are always present, keep them by name. No role gains more
// than PUBLIC held. cron keeps its row policy, so a role still sees only its own jobs. The login
// statement checks afterwards that PUBLIC holds nothing here and refuses the login if it does, so a
// failure here closes, it does not open. Idempotent: once PUBLIC holds nothing (including no default
// function EXECUTE), the guard sees nothing to mirror and does nothing.
const mirrorPublicThenRevokeSql = (schema: string) => `
        BEGIN
          IF to_regnamespace('${schema}') IS NOT NULL AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n'::"char", n.nspowner))) a
              WHERE n.nspname = '${schema}' AND a.grantee = 0
            UNION ALL
            SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
              aclexplode(coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 'S' ELSE 'r' END)::"char", c.relowner))) a
              WHERE n.nspname = '${schema}' AND c.relkind IN ('r','v','m','p','f','S') AND a.grantee = 0
            UNION ALL
            SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace,
              aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
              WHERE n.nspname = '${schema}' AND a.grantee = 0
          ) THEN
            FOR s IN
              SELECT format('GRANT %s ON SCHEMA %I TO %I', a.privilege_type, n.nspname, r.rolname) AS g
              FROM pg_catalog.pg_namespace n
              CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n'::"char", n.nspowner))) a
              CROSS JOIN LATERAL (${PRESERVED_ROLES_SQL}) r
              WHERE n.nspname = '${schema}' AND a.grantee = 0
              UNION ALL
              SELECT format('GRANT %s ON %s %s TO %I', a.privilege_type,
                            CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, c.oid::regclass, r.rolname) AS g
              FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 'S' ELSE 'r' END)::"char", c.relowner))) a
              CROSS JOIN LATERAL (${PRESERVED_ROLES_SQL}) r
              WHERE n.nspname = '${schema}' AND c.relkind IN ('r','v','m','p','f','S') AND a.grantee = 0
              UNION ALL
              SELECT format('GRANT %s ON ROUTINE %s TO %I', a.privilege_type, p.oid::regprocedure, r.rolname) AS g
              FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
              CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
              CROSS JOIN LATERAL (${PRESERVED_ROLES_SQL}) r
              WHERE n.nspname = '${schema}' AND a.grantee = 0
            LOOP
              BEGIN EXECUTE s.g;
              EXCEPTION WHEN undefined_object OR undefined_function OR undefined_table THEN
                NULL; -- object dropped/renamed since the scan: skip it. A lock_not_available is NOT caught
                      -- here: it propagates to the block's handler below, which rolls the whole block back.
              END;
            END LOOP;
            -- Bare, so a busy lock on any revoke also propagates. If a grant or a revoke cannot be taken,
            -- the handler below rolls back every grant AND revoke this block made, leaving PUBLIC exactly as
            -- it was — the login is then refused and the next refresh redoes the whole schema. Never revoke
            -- PUBLIC after skipping a grant, or a role would lose access for good.
            EXECUTE 'REVOKE ALL ON ALL ROUTINES IN SCHEMA ${schema} FROM PUBLIC';
            EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${schema} FROM PUBLIC';
            EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM PUBLIC';
            EXECUTE 'REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC';
          END IF;
        EXCEPTION WHEN OTHERS THEN
          -- A busy lock (or anything else) rolls this block's grants and revokes back, so PUBLIC keeps its
          -- rights whole rather than half-mirrored; the login statement's PUBLIC check then refuses the
          -- login, so this closes rather than opens, and the next refresh does the whole schema again.
          RAISE WARNING 'socket read-scope: could not re-scope schema ${schema} off PUBLIC: %', SQLERRM;
        END;`

// A role the owner made keeps its net/cron access through membership of the group, not a grant by name,
// so it can still be dropped and a backup that names it does not fail to restore on another server. New
// roles the owner makes are added to the group here. This runs on every refresh, not only while PUBLIC
// still holds the rights, so a role made after the first read-only login still gets the access. Between
// refreshes the owner can add one by hand with `GRANT ${SENDERS_GROUP} TO <role>`. On PostgreSQL 16 and
// up the membership is granted WITH INHERIT so a NOINHERIT role still gets the access; on 15, where a
// per-grant INHERIT does not exist, a NOINHERIT role the owner made does not inherit it (rare: roles
// inherit by default). The read group, its short-lived logins, and Socket's and Supabase's own roles
// are not added: the read group and its logins are read-only, and the own roles keep the rights by name.
const syncSendersGroupMembersSql = `
      DO $socket_senders$
      DECLARE r record; v16 boolean := current_setting('server_version_num')::int >= 160000;
      BEGIN
        FOR r IN
          SELECT rolname FROM pg_catalog.pg_roles
          WHERE NOT ${ownRoleSql('rolname')}
            AND rolname NOT LIKE 'pg\\_%'
            AND rolname NOT LIKE 'cli\\_login\\_%'
            AND rolname <> '${READ_GROUP}'
            AND rolname <> 'socket_copilot_reader'
            -- The AI service makes a login, powabase_agent_<32 hex>, for each agent that has
            -- a database tool, and manages its net/cron access itself (a member only when the agent may
            -- write). Runs of an app's users sign in as powabase_agent_user, which works only as
            -- authenticated or anon. The sync leaves both out. An owner who happens to use one of these
            -- shapes for a role of their own is simply not added here, which is harmless.
            AND rolname !~ '^powabase_agent_([0-9a-f]{32}|user)$'
            AND NOT pg_has_role(rolname, '${SENDERS_GROUP}', 'MEMBER')
        LOOP
          BEGIN
            IF v16 THEN
              EXECUTE format('GRANT ${SENDERS_GROUP} TO %I WITH INHERIT TRUE', r.rolname);
            ELSE
              EXECUTE format('GRANT ${SENDERS_GROUP} TO %I', r.rolname);
            END IF;
          EXCEPTION WHEN OTHERS THEN
            NULL; -- a role that cannot be granted the membership is skipped, not fatal
          END;
        END LOOP;
      END
      $socket_senders$;`

const refreshReadGroupSql = (wait: boolean) => `
      DO $socket_grants$
      DECLARE s record; o record; stmt text; tainted_views text[]; vname text;
      BEGIN
        ${
          wait
            ? ''
            : `-- Already healthy: the group holds grants of its own, no broad-read membership, and net/cron
        -- are not open to PUBLIC. Nothing to do, so return before taking the lock or scanning. A read
        -- refused for a table made since is handled by the one refresh-and-retry on that read (wait=true).
        IF EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
          WHERE acl.grantee = '${READ_GROUP}'::regrole AND acl.privilege_type = 'SELECT'
        )
        AND NOT COALESCE((SELECT pg_has_role('${READ_GROUP}', oid, 'MEMBER') FROM pg_catalog.pg_roles WHERE rolname = 'pg_read_all_data'), false)
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
            aclexplode(c.relacl) a WHERE n.nspname IN ('net', 'cron') AND a.grantee = 0
          UNION ALL
          SELECT 1 FROM pg_catalog.pg_namespace n, aclexplode(n.nspacl) a
            WHERE n.nspname IN ('net', 'cron') AND a.grantee = 0
        ) THEN RETURN; END IF;`
        }
        PERFORM set_config('lock_timeout', '3s', true);
        IF NOT pg_try_advisory_xact_lock(${REFRESH_LOCK}) THEN
          ${
            wait
              ? ''
              : `IF EXISTS (
                SELECT 1 FROM pg_catalog.pg_class c
                CROSS JOIN LATERAL aclexplode(c.relacl) acl
                WHERE acl.grantee = '${READ_GROUP}'::regrole AND acl.privilege_type = 'SELECT'
              ) THEN RETURN; END IF; -- the group holds a grant of its own (not a PUBLIC one): usable`
          }
          -- The group cannot serve the read yet${
            wait ? ', and a read was just refused' : ''
          }, so wait for the session that holds
          -- the lock to finish rather than go on; bounded by lock_timeout.
          BEGIN
            PERFORM pg_advisory_xact_lock(${REFRESH_LOCK});
          EXCEPTION WHEN lock_not_available THEN
            RETURN; -- did not come free in time; the caller retries the read
          END;
        END IF;
        -- Take every membership off the group first. A broad-read membership (pg_read_all_data and
        -- the like) would make the has_*_privilege checks below read true everywhere and skip the
        -- explicit grants, so the group must hold no such membership before the grants are worked out.
        FOR o IN
          SELECT r.rolname FROM pg_catalog.pg_auth_members am
          JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
          JOIN pg_catalog.pg_roles g ON g.oid = am.member
          WHERE g.rolname = '${READ_GROUP}'
        LOOP
          BEGIN EXECUTE format('REVOKE %I FROM ${READ_GROUP}', o.rolname);
          EXCEPTION WHEN OTHERS THEN NULL; -- a membership that cannot be revoked is caught by the
            -- login statement's check, which refuses the login rather than grant broad read
          END;
        END LOOP;
        FOR s IN
          SELECT n.nspname, n.oid FROM pg_catalog.pg_namespace n
          WHERE n.nspname NOT LIKE 'pg\\_%'
            AND n.nspname <> 'information_schema'
            AND NOT ${closedSchemaSqlForLogins('n.nspname')}
            AND NOT has_schema_privilege('${READ_GROUP}', n.oid, 'USAGE')
        LOOP
          BEGIN
            -- USAGE on the schema. A table made in it later is granted at the next login, and by the
            -- one refresh-and-retry when a read is refused for it.
            EXECUTE format('GRANT USAGE ON SCHEMA %I TO ${READ_GROUP}', s.nspname);
          EXCEPTION WHEN invalid_schema_name OR undefined_object OR lock_not_available THEN
            NULL; -- schema dropped/renamed since the scan, or an object lock was busy
          END;
        END LOOP;
        FOR o IN
          SELECT c.oid, c.relkind FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f', 'S')
            AND n.nspname NOT LIKE 'pg\\_%'
            AND n.nspname <> 'information_schema'
            AND NOT ${closedSchemaSqlForLogins('n.nspname')}
            AND NOT ${closedTableSqlForLogins('n.nspname', 'c.relname')}
            AND NOT ${columnRestrictedSql('n.nspname', 'c.relname')}
            AND NOT has_table_privilege('${READ_GROUP}', c.oid, 'SELECT')
        LOOP
          BEGIN
            IF o.relkind = 'S' THEN
              EXECUTE format('GRANT SELECT ON SEQUENCE %s TO ${READ_GROUP}', o.oid::regclass);
            ELSE
              EXECUTE format('GRANT SELECT ON TABLE %s TO ${READ_GROUP}', o.oid::regclass);
            END IF;
          EXCEPTION WHEN undefined_table OR undefined_object OR lock_not_available THEN
            NULL; -- table/sequence dropped/renamed since the scan, or an object lock was busy
          END;
        END LOOP;
        FOR o IN
          SELECT c.oid FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE ${closedTableSqlForLogins('n.nspname', 'c.relname')}
            AND has_table_privilege('${READ_GROUP}', c.oid, 'SELECT')
        LOOP
          BEGIN
            EXECUTE format('REVOKE ALL ON TABLE %s FROM ${READ_GROUP}', o.oid::regclass);
          EXCEPTION WHEN undefined_table OR undefined_object OR lock_not_available THEN
            NULL; -- closed table dropped since the scan, or an object lock was busy
          END;
        END LOOP;
        -- Column-restricted tables (auth.users, supabase_migrations.schema_migrations): readable,
        -- but SELECT is granted per open column so the closed columns (session/credential data, or
        -- migration SQL that can hold passwords) are never readable. Any table-level SELECT is
        -- stripped first so the column grants govern; then each open column the group still lacks is
        -- granted. A column named closed for that table, or one that looks like a secret, is left
        -- out, so a column a later version adds stays closed until it is reviewed.
        FOR o IN
          SELECT c.oid, n.nspname, c.relname FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
            AND ${columnRestrictedSql('n.nspname', 'c.relname')}
        LOOP
          BEGIN
            -- If a closed column is readable, a table-level grant is in place: strip it.
            IF EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = o.oid AND a.attnum > 0 AND NOT a.attisdropped
                AND ${closedColumnSql('(o.nspname || ' + "'.'" + ' || o.relname)', 'a.attname')}
                AND has_column_privilege('${READ_GROUP}', o.oid, a.attname, 'SELECT')
            ) THEN
              EXECUTE format('REVOKE SELECT ON TABLE %s FROM ${READ_GROUP}', o.oid::regclass);
            END IF;
            SELECT string_agg(
              format('GRANT SELECT (%I) ON TABLE %s TO ${READ_GROUP}', a.attname, o.oid::regclass),
              '; '
            ) INTO stmt
            FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = o.oid AND a.attnum > 0 AND NOT a.attisdropped
              AND NOT ${closedColumnSql('(o.nspname || ' + "'.'" + ' || o.relname)', 'a.attname')}
              AND NOT has_column_privilege('${READ_GROUP}', o.oid, a.attname, 'SELECT');
            IF stmt IS NOT NULL THEN EXECUTE stmt; END IF;
          EXCEPTION WHEN undefined_table OR undefined_object OR undefined_column OR lock_not_available THEN
            NULL; -- table/column dropped/renamed since the scan, or an object lock was busy
          END;
        END LOOP;
        -- A view reads its base tables with its OWNER's rights (unless it is security_invoker), so SELECT
        -- on a view is not the same as SELECT on what it reads: an owner's-rights view over closed data
        -- would hand the login what the closed-table and closed-column grants hold back. Take SELECT off
        -- every view and materialized view the group can read that reaches closed data, by the taint rule
        -- (a plain view that directly reads closed data, any materialized view whose sources reach it, and
        -- every view that reads one of those). A security_invoker view is left alone: it reads with the
        -- caller's rights, so the login is already refused at it. The login statement re-checks this and
        -- refuses the login if any tainted view is still readable, so a miss here closes, it does not open.
        -- Collect the names in one pass FIRST (resolved to text now, while the views exist), then revoke.
        -- Materializing up front means a view dropped by concurrent DDL after this scan turns into a name
        -- that no longer resolves, so its REVOKE raises undefined_table and is skipped, rather than a bare
        -- oid rendered as a number (a syntax error that the handler would not catch). A FOR loop over the
        -- query would instead resolve each name as its row is fetched, i.e. possibly after such a drop.
        WITH RECURSIVE ${TAINTED_VIEWS_CTE}
        SELECT array_agg((t.oid::regclass)::text) INTO tainted_views
        FROM socket_tainted t
        JOIN pg_catalog.pg_class c ON c.oid = t.oid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE has_schema_privilege('${READ_GROUP}', n.oid, 'USAGE')
          AND has_table_privilege('${READ_GROUP}', c.oid, 'SELECT');
        IF tainted_views IS NOT NULL THEN
          FOREACH vname IN ARRAY tainted_views LOOP
            BEGIN
              EXECUTE format('REVOKE ALL ON %s FROM ${READ_GROUP}', vname);
            EXCEPTION WHEN undefined_table OR undefined_object OR lock_not_available THEN
              NULL; -- view dropped/renamed since the scan, or an object lock was busy
            END;
          END LOOP;
        END IF;
${mirrorPublicThenRevokeSql('net')}
${mirrorPublicThenRevokeSql('cron')}
      END
      $socket_grants$;`

// Run inside the same statement batch as CREATE ROLE for a read-only login. It takes every membership
// off the group so the group reads only through its explicit grants, then refuses to make the login
// (raises, aborting the batch) if the group could still read broadly — it is a superuser or a member,
// directly or through another role, of pg_read_all_data, pg_monitor, pg_read_all_stats or
// pg_read_all_settings — or if net or cron is still open to PUBLIC. So if any of those could not be
// closed, no login is made and the read is refused, rather than a login being made that can read more
// than the project's own data.
const GROUP_SAFE_OR_RAISE = `
      DO $socket_guard$
      DECLARE m record; bad text;
      BEGIN
        FOR m IN
          SELECT r.rolname FROM pg_catalog.pg_auth_members am
          JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
          JOIN pg_catalog.pg_roles g ON g.oid = am.member
          WHERE g.rolname = '${READ_GROUP}'
        LOOP EXECUTE format('REVOKE %I FROM ${READ_GROUP}', m.rolname); END LOOP;
        IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = '${READ_GROUP}')
          OR COALESCE((SELECT pg_has_role('${READ_GROUP}', oid, 'MEMBER') FROM pg_catalog.pg_roles WHERE rolname = 'pg_read_all_data'), false)
          OR COALESCE((SELECT pg_has_role('${READ_GROUP}', oid, 'MEMBER') FROM pg_catalog.pg_roles WHERE rolname = 'pg_monitor'), false)
          OR COALESCE((SELECT pg_has_role('${READ_GROUP}', oid, 'MEMBER') FROM pg_catalog.pg_roles WHERE rolname = 'pg_read_all_stats'), false)
          OR COALESCE((SELECT pg_has_role('${READ_GROUP}', oid, 'MEMBER') FROM pg_catalog.pg_roles WHERE rolname = 'pg_read_all_settings'), false)
        THEN
          RAISE EXCEPTION 'read-only group % can still read broadly; refusing to create a login', '${READ_GROUP}';
        END IF;
        IF EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
            aclexplode(c.relacl) a WHERE n.nspname IN ('net', 'cron') AND a.grantee = 0
          UNION ALL
          SELECT 1 FROM pg_catalog.pg_namespace n, aclexplode(n.nspacl) a
            WHERE n.nspname IN ('net', 'cron') AND a.grantee = 0
        ) THEN
          RAISE EXCEPTION 'net or cron is still readable by PUBLIC; refusing to create a read-only login';
        END IF;
        -- The read group must not be a member, directly or through another role, of the net/cron group,
        -- or a read-only login (made IN ROLE the read group) would inherit net and cron. The membership
        -- sync never adds it, but the owner could, so the login is refused here if it ever holds it.
        IF COALESCE((SELECT pg_has_role('${READ_GROUP}', oid, 'MEMBER') FROM pg_catalog.pg_roles WHERE rolname = '${SENDERS_GROUP}'), false) THEN
          RAISE EXCEPTION 'read-only group % is a member of %; refusing to create a login', '${READ_GROUP}', '${SENDERS_GROUP}';
        END IF;
        -- The strongest check: what the group can actually read here, whatever the grant's source (an
        -- import, a dump, a GRANT ON ALL TABLES, or PUBLIC on a closed schema). It must be able to read
        -- no closed table and no closed column. Reading needs USAGE on the schema and SELECT on the
        -- object, so both are tested together. USAGE alone is not tested: it lets the group name an
        -- object, not read it, and an extension or the base image can give PUBLIC USAGE on a closed
        -- schema (for instance pgsodium or the TimescaleDB internals) whose contents the group still
        -- cannot read. A table in such a schema that PUBLIC does leave readable and that holds no
        -- project secret is skipped by name (harmlessPublicSchemaSql); every other closed schema's
        -- tables — vault, net, cron, supabase_functions, the _socket_ schemas — stay blockers.
        SELECT x.what INTO bad FROM (
          SELECT n.nspname || '.' || c.relname AS what
          FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
            AND (${closedTableSqlForLogins('n.nspname', 'c.relname')}
                 OR (${closedSchemaSqlForLogins('n.nspname')} AND NOT ${harmlessPublicSchemaSql('n.nspname')}))
            AND has_schema_privilege('${READ_GROUP}', n.oid, 'USAGE')
            AND has_table_privilege('${READ_GROUP}', c.oid, 'SELECT')
          UNION ALL
          SELECT n.nspname || '.' || c.relname || '.' || a.attname
          FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE ${columnRestrictedSql('n.nspname', 'c.relname')}
            AND ${closedColumnSql('(n.nspname || ' + "'.'" + ' || c.relname)', 'a.attname')}
            AND has_schema_privilege('${READ_GROUP}', n.oid, 'USAGE')
            AND has_column_privilege('${READ_GROUP}', c.oid, a.attname, 'SELECT')
        ) x
        LIMIT 1;
        IF bad IS NOT NULL THEN
          RAISE EXCEPTION 'read-only group % can read closed %; refusing to create a login', '${READ_GROUP}', bad;
        END IF;
        -- And no view or materialized view that reaches closed data. A view reads with its owner's rights
        -- unless it is security_invoker, so SELECT on a view the refresh left granted could still hand the
        -- login closed data through the view; the refresh revokes tainted views, and this refuses the
        -- login if one is still readable, whatever the grant's source.
        WITH RECURSIVE ${TAINTED_VIEWS_CTE}
        SELECT n.nspname || '.' || c.relname INTO bad
        FROM socket_tainted t
        JOIN pg_catalog.pg_class c ON c.oid = t.oid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE has_schema_privilege('${READ_GROUP}', n.oid, 'USAGE')
          AND has_table_privilege('${READ_GROUP}', c.oid, 'SELECT')
        LIMIT 1;
        IF bad IS NOT NULL THEN
          RAISE EXCEPTION 'read-only group % can read closed data through view %; refusing to create a login', '${READ_GROUP}', bad;
        END IF;
      END
      $socket_guard$;`

// Makes sure the group exists and its grants are current, in one locked statement batch. `wait` is
// passed to the refresh: false at login creation (the login just needs a usable group), true when a
// read was refused (wait for the in-progress refresh, then re-grant).
export const ensureReadGroup = (wait = false) =>
  withConcurrencyRetry(async () => {
    const { error } = await executeQuery({
      query: ensureReadGroupSql(wait),
    })
    if (error) throw error
  })

// A read-only login can refuse a query on purpose to make Socket refresh the group, once per refused
// query, which a full refresh each time would turn into a way to load the server. Two things keep that
// in check without bringing back the old race or leaving a just-made table refused:
//  - One refresh per database at a time. Concurrent refused reads wait for the same running refresh
//    rather than each starting one or returning early before it has finished — the case of ten clients
//    at a first use, or several reads right after a migration.
//  - A short window, counted from when the last refresh FINISHED. Inside it a refresh runs again only
//    if the schema has grown since (a relation with a newer oid), so a table made a moment ago is
//    still picked up at once, while a closed table probed over and over on an unchanged schema causes
//    no new refresh.
// Lifecycle refreshes (login creation, setup, restore, import) call ensureReadGroup directly and are
// never throttled.
const REFRESH_WINDOW_MS = 5000
const inFlightRefresh = new Map<string, Promise<void>>()
const lastRefreshDoneAt = new Map<string, number>()
const maxRelOidAtRefresh = new Map<string, number>()

// The greatest oid among ordinary relations: a cheap marker of whether the schema has grown. oids are
// below 2^32, within a safe JS integer, and do not wrap within a few seconds, so a strictly greater
// value means at least one relation was made since it was taken.
async function currentMaxRelOid(): Promise<number> {
  const { data, error } = await executeQuery({
    query: `SELECT COALESCE(max(oid)::bigint, 0) AS m FROM pg_catalog.pg_class WHERE relkind IN ('r', 'v', 'm', 'p', 'f')`,
  })
  if (error) throw error
  return Number((data?.[0] as { m?: string | number } | undefined)?.m ?? 0)
}

// Called by the query layer when a read-only query is refused for a missing privilege: a table or
// schema made since the last login, or a first use where another session is still filling the group.
export async function refreshReadGroupGrants() {
  const key = ownStackRef() ?? 'default'

  // Coalesce: if a refresh for this database is already running, wait for that same one and return.
  const running = inFlightRefresh.get(key)
  if (running) {
    await running
    return
  }

  // Claim the slot synchronously (no await before the set) so concurrent callers coalesce onto this
  // run rather than each starting their own.
  const run = (async () => {
    const doneAt = lastRefreshDoneAt.get(key)
    if (doneAt !== undefined && Date.now() - doneAt < REFRESH_WINDOW_MS) {
      const seen = maxRelOidAtRefresh.get(key)
      if (seen !== undefined) {
        let grew = true
        try {
          grew = (await currentMaxRelOid()) > seen
        } catch {
          grew = true // cannot tell — err toward refreshing
        }
        if (!grew) return // unchanged schema inside the window: skip the refresh
      }
    }
    await ensureReadGroup(true)
    // Only a refresh that finished starts the window; a failed one leaves the last success's window in
    // place, so the next refused read retries per that window rather than waiting one out.
    lastRefreshDoneAt.set(key, Date.now())
    try {
      maxRelOidAtRefresh.set(key, await currentMaxRelOid())
    } catch {
      maxRelOidAtRefresh.delete(key)
    }
  })()
  inFlightRefresh.set(key, run)
  try {
    await run
  } finally {
    inFlightRefresh.delete(key)
  }
}

const newLogin = () => ({
  // Both are made of hex digits, so they are safe inside a statement
  role: `${PREFIX}${crypto.randomBytes(8).toString('hex')}`,
  password: crypto.randomBytes(24).toString('hex'),
})
const inAnHour = () => new Date(Date.now() + LOGIN_ROLE_TTL_SECONDS * 1000).toISOString()

/** Ends the sessions of the named logins and removes them. Owned objects go to postgres. */
const dropRolesSql = (where: string) => `
  DO $socket$
  DECLARE login record;
  BEGIN
    FOR login IN
      SELECT r.rolname FROM pg_roles r
      WHERE r.rolname LIKE 'cli\\_login\\_%' AND (${where})
    LOOP
      BEGIN
        PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = login.rolname;
        EXECUTE format('REASSIGN OWNED BY %I TO postgres', login.rolname);
        EXECUTE format('DROP OWNED BY %I', login.rolname);
        EXECUTE format('DROP ROLE %I', login.rolname);
      EXCEPTION WHEN OTHERS THEN
        -- Still in use or already gone. It can no longer sign in once expired, and the
        -- next clean-up tries again.
        NULL;
      END;
    END LOOP;
  END
  $socket$;
`

// The guard (GROUP_SAFE_OR_RAISE) raises, aborting the CREATE, when the group could still read too
// much. The first refusal is often a grant that a refresh skipped because it had early-exited once the
// group held a grant of its own (so its revoke steps were never reached). So on a refusal we run one
// full refresh — no early-exit, so the revoke steps run — and try the batch once more. A second
// refusal means the scope could not be repaired (for instance a closed table left readable by PUBLIC),
// so no login is made and the caller's read is refused, rather than a login that reads more than the
// project's own data. The message names the offending table.
const isGuardRefusal = (error: unknown) =>
  error instanceof Error && /refusing to create a (?:read-only )?login/i.test(error.message)

async function createGuardedLogin(buildQuery: () => string) {
  const runBatch = () =>
    withConcurrencyRetry(async () => {
      const { error } = await executeQuery({ query: buildQuery() })
      if (error) throw error
    })
  try {
    await runBatch()
  } catch (error) {
    if (!isGuardRefusal(error)) throw error
    await ensureReadGroup(true)
    await runBatch()
  }
}

/**
 * The exact SQL that brings the read group up to date: its definition, then one full refresh.
 * `ensureReadGroup` runs this. Keeping it a pure builder lets a test exercise the exact SQL that ships.
 */
export const ensureReadGroupSql = (wait = false) =>
  `${ENSURE_READ_GROUP}\n${syncSendersGroupMembersSql}\n${refreshReadGroupSql(wait)}`

/**
 * The exact SQL that makes one read-only reader login: the guard, the expired-login cleanup, the role
 * IN ROLE the read group, its ONLY_READS lockdown, and its marker comment. `createReader` runs this via
 * the same builder, so a test and production share one definition.
 */
export const readerCreateSql = (
  role: string,
  password: string,
  validUntil: string,
  comment: string
) => `
      ${GROUP_SAFE_OR_RAISE}
      ${dropRolesSql('r.rolvaliduntil < now()')}
      CREATE ROLE ${role} LOGIN BYPASSRLS PASSWORD '${password}'
        VALID UNTIL '${validUntil}' IN ROLE ${READ_GROUP};
      ${ONLY_READS(role)}
      COMMENT ON ROLE ${role} IS '${comment}';
    `

/** Creates a login in the current project's database. Run inside the project's stack. */
export async function createLoginRole({
  tokenId,
  readOnly,
}: {
  tokenId: number
  readOnly: boolean
}) {
  if (readOnly) await assertReadOnlyAccess()
  if (readOnly) await ensureReadGroup()
  const { role, password } = newLogin()
  const buildQuery = () => `
      ${readOnly ? GROUP_SAFE_OR_RAISE : ''}
      ${dropRolesSql('r.rolvaliduntil < now()')}
      CREATE ROLE ${role} LOGIN PASSWORD '${password}'
        VALID UNTIL '${inAnHour()}'${readOnly ? `\n        IN ROLE ${READ_GROUP}` : '\n        IN ROLE postgres'};
      ${readOnly ? ONLY_READS(role) : ''}
      COMMENT ON ROLE ${role} IS '${marker(tokenId)}';
    `
  if (readOnly) {
    await createGuardedLogin(buildQuery)
  } else {
    await withConcurrencyRetry(async () => {
      const { error } = await executeQuery({ query: buildQuery() })
      if (error) throw error
    })
  }
  return { role, password, ttl_seconds: LOGIN_ROLE_TTL_SECONDS }
}

/**
 * The same kind of login for Socket itself, to run the SQL of a caller that may only read.
 * It reads the project's own data (its schemas, auth and storage) through the read group's explicit
 * grants, and nothing else: not the vault, the scheduler or Postgres's credential catalogs. Nobody
 * is told its password.
 */
export async function createReader(caller: Caller) {
  await ensureReadGroup()
  const { role, password } = newLogin()
  await createGuardedLogin(() =>
    readerCreateSql(role, password, inAnHour(), callerMarker(caller))
  )
  return { role, password }
}

/** Removes the logins a token created in the current project's database. */
export async function dropLoginRolesOfToken(tokenId: number) {
  const { error } = await executeQuery({
    query: dropRolesSql(
      `shobj_description(r.oid, 'pg_authid') = '${marker(Number(tokenId))}' OR r.rolvaliduntil < now()`
    ),
  })
  if (error) throw error
}

/**
 * Ends every database login a token created, in every running project. Called when the
 * token is deleted. A project that cannot be reached is skipped: its logins expire within
 * the hour anyway.
 */
export async function dropLoginRolesEverywhere(tokenId: number) {
  const projects = await getSocketProjects().catch(() => [])
  await Promise.all(
    projects
      .filter((project) => project.ref === 'default' || hasOwnStack(project))
      .filter((project) => project.status !== 'INACTIVE' && project.status !== 'PAUSING')
      .map(async (project) => {
        try {
          const stack = await getProjectStack(project.ref)
          await runWithProjectStack(stack, () => dropLoginRolesOfToken(tokenId))
        } catch (error) {
          console.warn(
            `Could not remove the database logins of a deleted token in ${project.ref}:`,
            error
          )
        }
      })
  )
}
