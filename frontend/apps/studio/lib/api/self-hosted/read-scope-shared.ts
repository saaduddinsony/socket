import { SECRET_COLUMN } from './copilot/safe-text'

// The one list of what a read-only principal may read, shared by the Copilot reader
// (copilot/read-scope.ts) and the read-only database logins (management/login-role.ts) so the two
// cannot drift apart.
//
// The two principals close almost the same set; two deliberate differences:
//  - Underscore schemas. Copilot closes every `^_` schema. The logins close only the ones Socket
//    and its services create (named in SERVICE_UNDERSCORE_SCHEMAS), so a user's own `_app` schema
//    stays readable through a read-only token.
//  - supabase_migrations. Copilot keeps it closed; the logins keep it open, because the CLI's
//    `migration list` and `db pull` read the migration history read-only (docs/supabase-cli.md).

/** Infrastructure schemas closed to BOTH Copilot and the read-only logins. */
export const SERVICE_SCHEMAS_ALWAYS = [
  'vault',
  'pgsodium',
  'pgsodium_masks',
  'cron',
  'net',
  'supabase_functions',
  'pgbouncer',
  'storage_vectors',
  'storage_catalog',
] as const

/**
 * Underscore-prefixed schemas that Socket and its services create, closed to the read-only logins
 * (which otherwise leave `^_` schemas open). Confirm against a live stack when the service set
 * changes.
 */
export const SERVICE_UNDERSCORE_SCHEMAS = [
  '_socket_metadata',
  '_socket_auth',
  '_socket_guard',
  '_analytics',
  '_realtime',
  '_supavisor',
  '_timescaledb_internal',
  '_timescaledb_cache',
  '_timescaledb_config',
] as const

/**
 * The underscore schemas Socket's own code creates (CREATE SCHEMA). Every one of these must be in
 * SERVICE_UNDERSCORE_SCHEMAS so the read-only logins close it. The read-scope-shared test fails if
 * the code creates an underscore schema that is not listed. External services' own underscore
 * schemas (_analytics, _realtime, _supavisor, _timescaledb_*) are not created by Socket's code and
 * are listed above from their services' known schema names.
 */
export const SOCKET_OWN_UNDERSCORE_SCHEMAS = [
  '_socket_metadata',
  '_socket_auth',
  '_socket_guard',
] as const

/**
 * Copilot's closed-schema list: SERVICE_SCHEMAS_ALWAYS plus supabase_migrations, and, via the `^_`
 * test in closedSchemaSql, every underscore schema. Kept in the exact order the SQL had before the
 * list was shared, so Copilot's behaviour is unchanged.
 */
export const CLOSED_SCHEMAS = [
  'vault',
  'pgsodium',
  'pgsodium_masks',
  'cron',
  'net',
  'supabase_functions',
  'supabase_migrations',
  'pgbouncer',
  'storage_vectors',
  'storage_catalog',
] as const

/**
 * Tables inside otherwise-open schemas that hold session or credential data, closed to both
 * principals. The auth tables are audited against gotrue v2.200.0's schema; auth.users stays
 * readable (see COLUMN_RESTRICTED_TABLES). The ai.workflow_* and ai.copilot_messages tables hold
 * settings that may contain keys and are closed to both principals.
 */
export const CLOSED_TABLES = [
  'ai.ai_provider_keys',
  'ai.workflow_blocks',
  'ai.workflow_block_logs',
  'ai.workflow_executions',
  'ai.workflow_approvals',
  'ai.copilot_messages',
  'auth.refresh_tokens',
  'auth.one_time_tokens',
  'auth.flow_state',
  'auth.mfa_factors',
  'auth.mfa_challenges',
  'auth.mfa_recovery_codes',
  'auth.sessions',
  'auth.oauth_authorizations',
  'auth.oauth_client_states',
  'auth.oauth_clients',
  'auth.custom_oauth_providers',
  'auth.scim_tokens',
  'auth.saml_relay_states',
  'auth.webauthn_credentials',
  'auth.webauthn_challenges',
  'auth.instances',
] as const

/** Tables closed to the read-only logins only, on top of CLOSED_TABLES. Currently none. */
export const CLOSED_TABLES_LOGINS_EXTRA = [] as readonly string[]

// The one permanent role that holds the read-only grants. Short-lived database logins are only
// members of it, so a project's dumps carry grants to this one stable role rather than to logins
// that have since expired, and simultaneous logins no longer each rewrite every table's rights.
// It is the Supabase-managed read role, which exists in every project, restore target, older server
// and the CLI's shadow database, so a dump's grants always name a role the target already has. Its
// broad read memberships are taken away and the login is made only after a check that they are gone
// (see login-role.ts), so if that ever failed the login is refused rather than given broad read.
export const READ_GROUP = 'supabase_read_only_user'

// The group role that holds the net and cron privileges. The roles that use net and cron keep their
// access by being members of this role rather than holding those privileges by name, so a role the
// project's owner made can still be dropped and a backup that names it does not fail to restore on
// another server. It is a plain group (no login, no BYPASSRLS), so a member still meets cron's row
// policy and sees only its own jobs.
export const SENDERS_GROUP = 'socket_net_cron'

// The exact roles the PostgreSQL 15 and 17 base images and Socket itself create, plus the net/cron
// group. Only these keep the net and cron privileges by name; every other role is treated as one the
// owner made and keeps that access through membership of SENDERS_GROUP instead. This is an exact
// list, not a prefix match, because a prefix can be forged: a role an owner calls socket_app or
// supabase_sync must not be mistaken for ours, or it would be granted by name and so become
// undroppable and break a restore elsewhere.
//
// A by-name grant is written into a backup, so only roles that BOTH images and EVERY Socket server
// have may be on this list: a name present on one image but not the other would make a backup from
// the first fail to restore on the second with "role does not exist". So pg_* predefined roles are
// out (they differ between 15 and 17, and widening them is wrong), and supabase_etl_admin is out (it
// is on the 17 image only; on 17 it becomes a member like an owner's role instead). The read group
// and the Copilot reader are read-only and never kept. supabase_functions_admin is not on the stock
// image but every Socket server makes it at first start (volumes/db/webhooks.sql, NOINHERIT), and it
// must keep net/cron by name precisely because it is NOINHERIT, so it stays on the list.
export const OWN_NET_CRON_ROLES = [
  SENDERS_GROUP,
  'postgres',
  'supabase_admin',
  'authenticator',
  'anon',
  'authenticated',
  'service_role',
  'dashboard_user',
  'pgbouncer',
  'supabase_auth_admin',
  'supabase_storage_admin',
  'supabase_functions_admin',
  'supabase_replication_admin',
]

// True when `rolname` (a SQL role-name expression) is one of the roles above. Parenthesised so it is
// safe under NOT and inside an AND/OR chain.
export const ownRoleSql = (rolname = 'rolname') =>
  `(${rolname} IN (${OWN_NET_CRON_ROLES.map((r) => `'${r}'`).join(', ')}))`

// Creates the read group and the net/cron group if they are missing, with the attributes the base
// image gives them but without any membership. Cheap and idempotent, so project setup runs it too.
// postgres is given the net/cron group WITH ADMIN OPTION so the owner, who works as postgres in the
// SQL editor, can add a role they just made to the group by hand with `GRANT ${SENDERS_GROUP} TO
// <role>` without waiting for the next read-only login's refresh to add it.
export const ENSURE_READ_GROUP = `
      DO $socket_read_group$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${READ_GROUP}') THEN
          BEGIN
            CREATE ROLE ${READ_GROUP} WITH LOGIN BYPASSRLS;
          EXCEPTION WHEN duplicate_object OR unique_violation THEN
            NULL; -- another connection made it at the same moment
          END;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${SENDERS_GROUP}') THEN
          BEGIN
            CREATE ROLE ${SENDERS_GROUP} WITH NOLOGIN;
          EXCEPTION WHEN duplicate_object OR unique_violation THEN
            NULL; -- another connection made it at the same moment
          END;
        END IF;
        BEGIN
          EXECUTE 'GRANT ${SENDERS_GROUP} TO postgres WITH ADMIN OPTION';
        EXCEPTION WHEN OTHERS THEN
          NULL; -- postgres absent, or already holds it: the owner still has the dashboard and the refresh
        END;
      END
      $socket_read_group$;`

const quote = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ')

/**
 * Copilot's closed-schema test: every underscore schema and the fixed list. `nsp` is the
 * schema-name expression (e.g. `n.nspname`).
 */
export const closedSchemaSql = (nsp = 'n.nspname') =>
  `(${nsp} ~ '^_' OR ${nsp} IN (${quote(CLOSED_SCHEMAS)}))`

/**
 * The read-only logins' closed-schema test: the always-closed service schemas and the named Socket
 * service underscore schemas — not every `^_` schema, and not supabase_migrations.
 */
export const closedSchemaSqlForLogins = (nsp = 'n.nspname') =>
  `(${nsp} IN (${quote([...SERVICE_SCHEMAS_ALWAYS, ...SERVICE_UNDERSCORE_SCHEMAS])}))`

/**
 * Closed service schemas that the base image or an extension leaves readable to PUBLIC, holding no
 * project secret. A read-only login inherits PUBLIC's read here, and the refresh cannot revoke a
 * PUBLIC grant on tables another component owns, so refusing the login over them would stop every
 * read-only login on an ordinary server (a "broken feature"). These hold only the extension's own
 * catalog, read at the caller's own rights — surveyed on the supabase/postgres 15 and 17 images with
 * the dashboard's extensions on: the TimescaleDB internal schemas expose only their background-job
 * catalog (bgw_job and the like), which every role can read on any TimescaleDB install. pgsodium is
 * NOT listed: its key tables and views are not PUBLIC-readable and its writing functions are blocked
 * in a read-only transaction, so dropping the bare-USAGE check already clears it, and a table there
 * that ever did become readable would still be caught. The genuine secret schemas (vault, net, cron,
 * supabase_functions, the _socket_ schemas) are not PUBLIC-readable and stay blockers.
 */
export const HARMLESS_PUBLIC_SCHEMAS = [
  '_timescaledb_internal',
  '_timescaledb_cache',
  '_timescaledb_config',
] as const

/** SQL that is true when a schema is one of the harmless base-image/extension PUBLIC schemas. */
export const harmlessPublicSchemaSql = (nsp = 'n.nspname') =>
  `(${nsp} IN (${quote(HARMLESS_PUBLIC_SCHEMAS)}))`

/** Copilot's closed-table test: CLOSED_TABLES. */
export const closedTableSql = (nsp = 'n.nspname', rel = 'c.relname') =>
  `(${nsp} || '.' || ${rel} IN (${quote(CLOSED_TABLES)}))`

/** The read-only logins' closed-table test: CLOSED_TABLES plus the login-only extras. */
export const closedTableSqlForLogins = (nsp = 'n.nspname', rel = 'c.relname') =>
  `(${nsp} || '.' || ${rel} IN (${quote([...CLOSED_TABLES, ...CLOSED_TABLES_LOGINS_EXTRA])}))`

/**
 * Tables that stay readable but with some columns closed. The read-only logins get column-level
 * SELECT on every column except the closed ones, so the table is still readable (name the columns)
 * while its session/credential columns are not. A user's own view over such a table is unaffected —
 * a view runs with its owner's rights, which stays the user's choice.
 */
/**
 * The named closed columns of each column-restricted table, applied by name so the set is explicit.
 * - auth.users: session/credential columns; the rest of the user row stays readable.
 * - supabase_migrations.schema_migrations: the migration SQL, which can contain passwords from
 *   ALTER ROLE / CREATE USER MAPPING and the like; version and name stay readable so the CLI's
 *   `migration list` and `db pull` work. (`migration fetch`, which reads the SQL, needs a token that
 *   may write — see docs/supabase-cli.md.)
 * The SECRET_COLUMN pattern below keeps any other column whose name looks like a secret closed too,
 * so a column a later version adds is closed until it is reviewed.
 */
export const COLUMN_RESTRICTED_COLUMNS: Record<string, readonly string[]> = {
  'auth.users': [
    'encrypted_password',
    'confirmation_token',
    'recovery_token',
    'email_change_token_new',
    'email_change_token_current',
    'phone_change_token',
    'reauthentication_token',
  ],
  'supabase_migrations.schema_migrations': ['statements'],
}

export const COLUMN_RESTRICTED_TABLES = Object.keys(COLUMN_RESTRICTED_COLUMNS)

/** Kept for the error hint and the test: auth.users' named closed columns. */
export const USERS_CLOSED_COLUMNS = COLUMN_RESTRICTED_COLUMNS['auth.users']

// The Copilot secret-column pattern, in Postgres form, so a column whose name looks like a secret
// (token, password, *_key, encrypted, recovery_code, …) stays closed in a column-restricted table
// even if it is not named above. Derived from the one SECRET_COLUMN source so the two cannot drift;
// the JS `\b` word-boundary (no Postgres equivalent needed here) is dropped, which only widens the
// match, i.e. closes more.
export const SECRET_COLUMN_SQL = SECRET_COLUMN.source.replace(/\\b/g, '')

/**
 * SQL that is true when column `col` of the column-restricted table named by `tableExpr`
 * (schema.table) is closed: it looks like a secret, or it is named for that table above.
 */
export const closedColumnSql = (tableExpr: string, col = 'a.attname') =>
  `(${col} ~* '${SECRET_COLUMN_SQL}' OR ${Object.entries(COLUMN_RESTRICTED_COLUMNS)
    .map(([table, cols]) => `(${tableExpr} = '${table}' AND ${col} IN (${quote(cols)}))`)
    .join(' OR ')})`

/** SQL that is true when a table is column-restricted. */
export const columnRestrictedSql = (nsp = 'n.nspname', rel = 'c.relname') =>
  `(${nsp} || '.' || ${rel} IN (${quote(COLUMN_RESTRICTED_TABLES)}))`

/**
 * A recursive CTE body (everything after `WITH RECURSIVE`, no leading `WITH`) that ends with a relation
 * `socket_tainted(oid)` holding the oids of every view and materialized view that would hand a read-only
 * login closed data. A view reads with its OWNER's rights unless it is security_invoker, so SELECT on a
 * view is not the same as SELECT on its base tables. Prepend `WITH RECURSIVE ` and append a final SELECT.
 *
 * The rule (matches the observed behaviour on Postgres 15 and 17):
 *  - A view reads closed data if its ON SELECT rule depends (pg_depend) on a closed table's row, on a
 *    named closed column (refobjsubid = that column), OR it touches a column-restricted table AND its rule
 *    holds a WHOLE-ROW reference to a row of it. A whole-row reference (row_to_json(u), to_jsonb(u),
 *    u::text, a bare row Var, a field access off one, a row passed to a function) reads every column.
 *    pg_depend records it only as a single refobjsubid=0 dependency, and that dependency is not retained
 *    once any one column of the same table is also named, so a per-column pg_depend scan alone would not
 *    see it. A whole-row reference always leaves a Var with attribute 0 in the rule's node tree
 *    (pg_rewrite.ev_action), which is what this CTE matches. refobjsubid=0 on its own is NOT treated as
 *    "all columns" (e.g. count(*) leaves no whole-row Var and stays readable).
 *  - Closed columns include a STORED generated column of a column-restricted table whose generation
 *    expression reads a closed column (the dependency otherwise points at the safe-named generated column).
 *  - The closed-table set follows partitioning/inheritance down to every child, so a view over a partition
 *    or child of a closed table is caught, not only one over the parent.
 *  - A plain (owner's-rights) view that DIRECTLY reads closed data is an origin. A security_invoker view
 *    is NOT an origin: its own reads are checked against the querying role, so the read-only login is
 *    refused at it. A materialized view is an origin if its dependencies reach closed data through ANY
 *    view (invoker or not), because its refresh runs with the owner's rights and it then holds the values.
 *  - Taint propagates UP from an origin through every view/matview that reads it, whatever that reader's
 *    own invoker flag, because the login reads each granted node in turn.
 * Not matched here (a closed value reaching an open-looking column, which no view rule exposes):
 * a SECURITY DEFINER function that returns closed data, a materialized view or table physically filled
 * from such a function or from closed data, and a default/trigger/expression that copies a closed value
 * into an open column. Those are operator concerns, noted in docs/supabase-cli.md.
 */
export const TAINTED_VIEWS_CTE = `
socket_svc_schema AS (SELECT unnest(ARRAY[${quote([
  ...SERVICE_SCHEMAS_ALWAYS,
  ...SERVICE_UNDERSCORE_SCHEMAS,
])}]) AS s),
socket_harmless AS (SELECT unnest(ARRAY[${quote(HARMLESS_PUBLIC_SCHEMAS)}]) AS s),
socket_closed_tbl AS (SELECT unnest(ARRAY[${quote([
  ...CLOSED_TABLES,
  ...CLOSED_TABLES_LOGINS_EXTRA,
])}]) AS t),
socket_colrestr AS (SELECT unnest(ARRAY[${quote(COLUMN_RESTRICTED_TABLES)}]) AS t),
socket_view_deps AS (
  SELECT r.ev_class AS view_oid, d.refobjid AS ref_oid, d.refobjsubid AS ref_col
  FROM pg_catalog.pg_rewrite r
  JOIN pg_catalog.pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
                             AND d.deptype = 'n' AND d.refclassid = 'pg_class'::regclass
  WHERE r.ev_type = '1' AND d.refobjid <> r.ev_class
),
socket_wholerow AS (
  -- A view/matview whose ON SELECT rule contains a whole-row Var (attribute 0): row_to_json, to_jsonb,
  -- a row cast, a bare row reference, a field access off a row, a row passed to a function, anywhere in
  -- the rule (target list, subquery, CTE, join, lateral). This is what a per-column pg_depend scan misses.
  SELECT r.ev_class AS view_oid FROM pg_catalog.pg_rewrite r
  WHERE r.ev_type = '1' AND r.ev_action::text ~ ':varattno 0 '
),
socket_closed_col AS (
  SELECT c.oid AS relid, a.attnum
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE ${columnRestrictedSql('n.nspname', 'c.relname')}
    AND ${closedColumnSql("(n.nspname || '.' || c.relname)", 'a.attname')}
  UNION
  -- A stored generated column of a column-restricted table whose expression reads a closed column (its
  -- own dependency points at this safe-looking column, not at the closed source).
  SELECT c.oid AS relid, a.attnum
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                                AND a.attgenerated <> ''
  JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE ${columnRestrictedSql('n.nspname', 'c.relname')}
    AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) ~* '${SECRET_COLUMN_SQL}'
),
socket_closed_whole(relid) AS (
  SELECT c.oid
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE ${closedTableSqlForLogins('n.nspname', 'c.relname')}
     OR (${closedSchemaSqlForLogins('n.nspname')} AND NOT ${harmlessPublicSchemaSql('n.nspname')})
  UNION
  -- partitions and inheritance children of a closed table are closed too
  SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN socket_closed_whole w ON w.relid = i.inhparent
),
socket_invoker AS (
  -- Alias must not be a single letter that a PL/pgSQL block embedding this CTE declares as a
  -- variable (e.g. the refresh block's record variable o); Postgres would bind the variable and
  -- raise "record ... is not assigned yet". Keep aliases here multi-letter and block-variable-free.
  SELECT c.oid FROM pg_catalog.pg_class c
  WHERE c.relkind = 'v' AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_options_to_table(c.reloptions) opt
    WHERE opt.option_name = 'security_invoker' AND opt.option_value::boolean
  )
),
socket_direct_closed AS (
  SELECT DISTINCT vd.view_oid
  FROM socket_view_deps vd
  JOIN pg_catalog.pg_class c ON c.oid = vd.ref_oid AND c.relkind IN ('r', 'p', 'f')
  WHERE vd.ref_oid IN (SELECT relid FROM socket_closed_whole)
     OR EXISTS (SELECT 1 FROM socket_closed_col cc WHERE cc.relid = vd.ref_oid AND cc.attnum = vd.ref_col)
     OR (vd.ref_oid IN (SELECT relid FROM socket_closed_col) AND vd.view_oid IN (SELECT view_oid FROM socket_wholerow))
),
socket_reaches_closed(oid) AS (
  SELECT view_oid FROM socket_direct_closed
  UNION
  SELECT vd.view_oid FROM socket_view_deps vd JOIN socket_reaches_closed r ON r.oid = vd.ref_oid
),
socket_tainted_matview AS (
  SELECT c.oid FROM pg_catalog.pg_class c
  WHERE c.relkind = 'm' AND c.oid IN (SELECT oid FROM socket_reaches_closed)
),
socket_origin(oid) AS (
  SELECT view_oid FROM socket_direct_closed WHERE view_oid NOT IN (SELECT oid FROM socket_invoker)
  UNION
  SELECT oid FROM socket_tainted_matview
),
socket_tainted(oid) AS (
  SELECT oid FROM socket_origin
  UNION
  SELECT vd.view_oid FROM socket_view_deps vd JOIN socket_tainted t ON t.oid = vd.ref_oid
)`
