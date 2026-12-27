// The SQL that makes `postgres` the owner of what a person made in their project's database.
//
// Older versions of Socket ran a person's SQL as `supabase_admin`, a superuser, so its tables,
// functions and the like belong to that role. The normal owner of a project is `postgres`, as on
// Supabase. Everything here runs as `supabase_admin` with only pg_catalog in its search path.

/** Schemas of the services and of Socket. What is in them stays with the role that made it. */
const SYSTEM_SCHEMAS = [
  "information_schema",
  "auth",
  "storage",
  "realtime",
  "_realtime",
  "extensions",
  "graphql",
  "graphql_public",
  "vault",
  "pgsodium",
  "pgsodium_masks",
  "pgbouncer",
  "pgtle",
  "net",
  "cron",
  "repack",
  "supabase_functions",
  "_analytics",
  "_supavisor",
];

const isUserSchema = (name: string) =>
  `(${name} !~ '^(pg_|_socket)' AND ${name} NOT IN (${SYSTEM_SCHEMAS.map((schema) => `'${schema}'`).join(", ")}))`;

/** Tables that a service writes to as a superuser. Nobody else may hang a trigger on them. */
const isServiceTable = (relation: string, schema: string) =>
  `(${schema} = 'realtime' OR (${relation}.relowner IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolsuper) AND NOT ${isUserSchema(schema)}))`;

/** Everything in a person's schemas that still belongs to the superuser, except its triggers' functions */
const OWNED = `
  SELECT found.classid, found.objid, found.step
  FROM (
    SELECT 'pg_catalog.pg_namespace'::regclass AS classid, n.oid AS objid, n.nspowner AS owner,
           n.nspname AS schema, 1 AS step
    FROM pg_catalog.pg_namespace n
    UNION ALL
    SELECT 'pg_catalog.pg_class'::regclass, c.oid, c.relowner, n.nspname, 2
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
       -- The sequence of a column follows its table
       OR (c.relkind = 'S' AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_depend d
         WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid
           AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjsubid > 0
           AND d.deptype IN ('a', 'i')
       ))
    UNION ALL
    SELECT 'pg_catalog.pg_type'::regclass, t.oid, t.typowner, n.nspname, 3
    FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
    WHERE t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND c.relkind = 'c')
    UNION ALL
    SELECT 'pg_catalog.pg_proc'::regclass, p.oid, p.proowner, n.nspname, 4
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    -- What a trigger runs in a session of a service has to stay out of reach
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace tn ON tn.oid = c.relnamespace
      WHERE t.tgfoid = p.oid AND NOT t.tgisinternal AND ${isServiceTable("c", "tn.nspname")}
    )
    UNION ALL
    SELECT 'pg_catalog.pg_collation'::regclass, o.oid, o.collowner, n.nspname, 5
    FROM pg_catalog.pg_collation o JOIN pg_catalog.pg_namespace n ON n.oid = o.collnamespace
    UNION ALL
    SELECT 'pg_catalog.pg_operator'::regclass, o.oid, o.oprowner, n.nspname, 5
    FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace
    UNION ALL
    SELECT 'pg_catalog.pg_ts_dict'::regclass, o.oid, o.dictowner, n.nspname, 5
    FROM pg_catalog.pg_ts_dict o JOIN pg_catalog.pg_namespace n ON n.oid = o.dictnamespace
    UNION ALL
    SELECT 'pg_catalog.pg_ts_config'::regclass, o.oid, o.cfgowner, n.nspname, 5
    FROM pg_catalog.pg_ts_config o JOIN pg_catalog.pg_namespace n ON n.oid = o.cfgnamespace
    UNION ALL
    SELECT 'pg_catalog.pg_statistic_ext'::regclass, o.oid, o.stxowner, n.nspname, 5
    FROM pg_catalog.pg_statistic_ext o JOIN pg_catalog.pg_namespace n ON n.oid = o.stxnamespace
    UNION ALL
    SELECT 'pg_catalog.pg_foreign_server'::regclass, s.oid, s.srvowner, 'public', 6
    FROM pg_catalog.pg_foreign_server s
    UNION ALL
    SELECT 'pg_catalog.pg_publication'::regclass, p.oid, p.pubowner, 'public', 7
    FROM pg_catalog.pg_publication p
    UNION ALL
    SELECT 'pg_catalog.pg_event_trigger'::regclass, e.oid, e.evtowner, n.nspname, 8
    FROM pg_catalog.pg_event_trigger e JOIN pg_catalog.pg_proc p ON p.oid = e.evtfoid
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  ) found
  LEFT JOIN pg_catalog.pg_depend member
    ON member.classid = found.classid AND member.objid = found.objid AND member.deptype = 'e'
  LEFT JOIN pg_catalog.pg_extension extension ON extension.oid = member.refobjid
  WHERE found.owner = 'supabase_admin'::regrole AND ${isUserSchema("found.schema")}
    -- What an extension brought belongs to the extension. The queues are a person's own.
    AND (extension.oid IS NULL OR extension.extname = 'pgmq')
`;

export const STATUS_SQL = `
  SELECT
    pg_catalog.to_regprocedure('_socket_guard.refuse_trigger()') IS NOT NULL AS prepared,
    coalesce(pg_catalog.current_setting('supautils.reserved_memberships', true), '') AS reserved,
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = 'pg_write_all_data'::regrole
    ) AS writers,
    EXISTS (${OWNED}) AS owned,
    pg_catalog.to_regclass('cron.job') IS NOT NULL AS cron,
    -- Both are looked at: a restored database is new, and its schema public belongs to whoever
    -- owns the database until it is given to the owner of the project
    (SELECT datdba = 'postgres'::regrole FROM pg_catalog.pg_database
     WHERE datname = pg_catalog.current_database())
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_namespace
      WHERE nspname = 'public' AND nspowner = 'pg_database_owner'::regrole
    ) AS "ownsDatabase"
`;

export const CRON_JOBS_SQL = `
  SELECT EXISTS (SELECT 1 FROM cron.job WHERE username = 'supabase_admin') AS found
`;

/** Scheduled jobs run as the role that made them. This one works as the owner of the project. */
export const TAKE_CRON_JOBS_SQL = `
  UPDATE cron.job SET username = 'postgres' WHERE username = 'supabase_admin'
`;

/**
 * Once per database: new tables of `postgres` get the same rights as those of the superuser
 * had, and nobody but a superuser can hang a trigger on a table that a service writes to.
 * The function it ends with also marks the database as prepared, in its backups too.
 */
export const PREPARE_SQL = `
  DO $socket$
  DECLARE item record;
  BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(724193001);
    IF pg_catalog.to_regprocedure('_socket_guard.refuse_trigger()') IS NOT NULL THEN RETURN; END IF;

    -- Rights that new objects get, where a person set them for the superuser only
    FOR item IN
      SELECT mine.defaclnamespace AS schema, mine.defaclobjtype AS kind, acl.grantee,
             acl.privilege_type, acl.is_grantable
      FROM pg_catalog.pg_default_acl mine
      LEFT JOIN pg_catalog.pg_namespace n ON n.oid = mine.defaclnamespace,
        pg_catalog.aclexplode(mine.defaclacl) acl
      WHERE mine.defaclrole = 'supabase_admin'::regrole AND mine.defaclnamespace <> 0
        AND ${isUserSchema("n.nspname")} AND acl.grantee <> 'supabase_admin'::regrole
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_default_acl own
          WHERE own.defaclrole = 'postgres'::regrole AND own.defaclobjtype = mine.defaclobjtype
            AND own.defaclnamespace = mine.defaclnamespace
        )
    LOOP
      EXECUTE pg_catalog.format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA %s GRANT %s ON %s TO %s%s',
        item.schema::regnamespace, item.privilege_type,
        CASE item.kind WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' ELSE 'TYPES' END,
        CASE item.grantee WHEN 0 THEN 'PUBLIC' ELSE item.grantee::regrole::text END,
        CASE WHEN item.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
      );
    END LOOP;
    -- Where both have them, a right that a person took away stays away
    FOR item IN
      SELECT own.defaclnamespace AS schema, own.defaclobjtype AS kind, acl.grantee, acl.privilege_type
      FROM pg_catalog.pg_default_acl own, pg_catalog.aclexplode(own.defaclacl) acl
      WHERE own.defaclrole = 'postgres'::regrole AND own.defaclnamespace = 'public'::regnamespace
        AND acl.grantee NOT IN ('postgres'::regrole, 'supabase_admin'::regrole)
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_default_acl mine, pg_catalog.aclexplode(mine.defaclacl) kept
          WHERE mine.defaclrole = 'supabase_admin'::regrole AND mine.defaclobjtype = own.defaclobjtype
            AND mine.defaclnamespace = own.defaclnamespace
            AND kept.grantee = acl.grantee AND kept.privilege_type = acl.privilege_type
        )
    LOOP
      EXECUTE pg_catalog.format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE %s ON %s FROM %s',
        item.privilege_type,
        CASE item.kind WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' ELSE 'TYPES' END,
        CASE item.grantee WHEN 0 THEN 'PUBLIC' ELSE item.grantee::regrole::text END
      );
    END LOOP;
    -- "Nobody may run a new function unless I say so" is a rule for the whole database
    FOR item IN
      SELECT mine.defaclobjtype AS kind FROM pg_catalog.pg_default_acl mine
      WHERE mine.defaclrole = 'supabase_admin'::regrole AND mine.defaclnamespace = 0
        AND mine.defaclobjtype IN ('f', 'T')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(mine.defaclacl) acl WHERE acl.grantee = 0)
    LOOP
      EXECUTE pg_catalog.format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE ALL ON %s FROM PUBLIC',
        CASE item.kind WHEN 'f' THEN 'FUNCTIONS' ELSE 'TYPES' END
      );
    END LOOP;

    -- Triggers that a service would run for somebody else
    FOR item IN
      SELECT t.tgname, t.tgrelid::regclass AS relation, p.oid::regprocedure AS function
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
      WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgparentid = 0
        AND ${isServiceTable("c", "n.nspname")}
        AND p.proowner IN (SELECT oid FROM pg_catalog.pg_roles WHERE NOT rolsuper AND rolname !~ '^supabase_')
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE %s DISABLE TRIGGER %I', item.relation, item.tgname);
      RAISE WARNING 'The trigger % on % is off, because it would run with the rights of a service', item.tgname, item.relation;
    END LOOP;

    IF pg_catalog.to_regnamespace('_realtime') IS NOT NULL THEN
      ALTER SCHEMA _realtime OWNER TO supabase_admin;
    END IF;

    IF pg_catalog.to_regnamespace('_socket_metadata') IS NOT NULL THEN
      REVOKE ALL ON ALL TABLES IN SCHEMA _socket_metadata FROM postgres, service_role;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA _socket_metadata FROM postgres, service_role;
    END IF;

    CREATE SCHEMA IF NOT EXISTS _socket_guard;
    REVOKE ALL ON SCHEMA _socket_guard FROM PUBLIC;
    CREATE FUNCTION _socket_guard.refuse_trigger() RETURNS event_trigger
      LANGUAGE plpgsql SET search_path = pg_catalog AS $guard$
    BEGIN
      IF (SELECT rolsuper OR rolname = 'supabase_realtime_admin' FROM pg_catalog.pg_roles
          WHERE rolname = current_user) THEN RETURN; END IF;
      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_event_trigger_ddl_commands() command
        JOIN pg_catalog.pg_trigger t ON t.oid = command.objid
        JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE command.classid = 'pg_catalog.pg_trigger'::regclass AND ${isServiceTable("c", "n.nspname")}
      ) THEN
        RAISE EXCEPTION 'Triggers on this table are not possible, because a service of Socket writes to it'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END
    $guard$;
    DROP EVENT TRIGGER IF EXISTS socket_guard;
    CREATE EVENT TRIGGER socket_guard ON ddl_command_end WHEN TAG IN ('CREATE TRIGGER')
      EXECUTE FUNCTION _socket_guard.refuse_trigger();
    ALTER EVENT TRIGGER socket_guard ENABLE ALWAYS;
  END
  $socket$;
`;

export const HAND_OVER_SQL = `
  DO $socket$
  DECLARE
    item record;
    object record;
    mapping record;
    busy int := 0;
  BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(724193001);
    -- A table in use is tried again later, so that no app has to wait for this
    PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    FOR item IN
      SELECT * FROM (${OWNED}) owned ORDER BY step, objid
    LOOP
      BEGIN
        SELECT * INTO object FROM pg_catalog.pg_identify_object(item.classid, item.objid, 0);
        IF object.type IN ('event trigger', 'publication') THEN
          -- ALTER gives some of these to a superuser only. Making the role one for a moment would
          -- let its event triggers run as one, so the owner is written down directly.
          IF object.type = 'publication' THEN
            UPDATE pg_catalog.pg_publication SET pubowner = 'postgres'::regrole WHERE oid = item.objid;
          ELSE
            UPDATE pg_catalog.pg_event_trigger SET evtowner = 'postgres'::regrole WHERE oid = item.objid;
          END IF;
          INSERT INTO pg_catalog.pg_shdepend (dbid, classid, objid, objsubid, refclassid, refobjid, deptype)
          SELECT oid, item.classid, item.objid, 0, 'pg_catalog.pg_authid'::regclass, 'postgres'::regrole, 'o'
          FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database();
        ELSIF object.type = 'server' THEN
          FOR mapping IN
            SELECT (
              SELECT pg_catalog.string_agg(pg_catalog.format('%I %L', pg_catalog.split_part(entry, '=', 1),
                       pg_catalog.substr(entry, pg_catalog.strpos(entry, '=') + 1)), ', ')
              FROM pg_catalog.unnest(m.umoptions) entry
            ) AS options
            FROM pg_catalog.pg_user_mapping m
            WHERE m.umserver = item.objid AND m.umuser = 'supabase_admin'::regrole
          LOOP
            EXECUTE pg_catalog.format('CREATE USER MAPPING IF NOT EXISTS FOR postgres SERVER %s', object.identity)
              || coalesce(' OPTIONS (' || mapping.options || ')', '');
          END LOOP;
          FOR mapping IN
            SELECT w.fdwname FROM pg_catalog.pg_foreign_server f
            JOIN pg_catalog.pg_foreign_data_wrapper w ON w.oid = f.srvfdw WHERE f.oid = item.objid
          LOOP
            EXECUTE pg_catalog.format('GRANT USAGE ON FOREIGN DATA WRAPPER %I TO postgres WITH GRANT OPTION', mapping.fdwname);
          END LOOP;
          EXECUTE pg_catalog.format('ALTER SERVER %s OWNER TO postgres', object.identity);
        ELSE
          EXECUTE pg_catalog.format('ALTER %s %s OWNER TO postgres',
            CASE
              WHEN object.type IN ('function', 'procedure', 'aggregate') THEN 'ROUTINE'
              WHEN object.type = 'statistics object' THEN 'STATISTICS'
              ELSE object.type
            END,
            CASE WHEN object.type = 'aggregate' THEN item.objid::regprocedure::text ELSE object.identity END);
        END IF;
      EXCEPTION
        WHEN lock_not_available THEN
          busy := busy + 1;
          EXIT WHEN busy >= 3;
        WHEN OTHERS THEN
          RAISE WARNING 'Socket could not hand over % %: %', object.type, object.identity, SQLERRM;
      END;
    END LOOP;
    UPDATE pg_catalog.pg_extension SET extowner = 'postgres'::regrole
    WHERE extname = 'pgmq' AND extowner = 'supabase_admin'::regrole;
  END
  $socket$;
`;

/**
 * A role that may write everything could write into the tables of the services too. Whoever had
 * that keeps it for the person's own schemas.
 */
export const REVOKE_WRITERS_SQL = `
  DO $socket$
  DECLARE
    writer record;
    target record;
  BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(724193001);
    FOR writer IN
      SELECT m.member::regrole AS name FROM pg_catalog.pg_auth_members m
      WHERE m.roleid = 'pg_write_all_data'::regrole
    LOOP
      IF writer.name <> 'postgres'::regrole THEN
        FOR target IN SELECT nspname FROM pg_catalog.pg_namespace WHERE ${isUserSchema("nspname")} LOOP
          EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA %I TO %s', target.nspname, writer.name);
          EXECUTE pg_catalog.format('GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %s', target.nspname, writer.name);
          EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA %I GRANT INSERT, UPDATE, DELETE ON TABLES TO %s', target.nspname, writer.name);
        END LOOP;
      END IF;
      EXECUTE pg_catalog.format('REVOKE pg_write_all_data FROM %s', writer.name);
    END LOOP;
  END
  $socket$;
`;

/**
 * The first project's database also holds Socket's own records, so removing or renaming all of
 * it is for the server's own admin. Its role keeps every other right of an owner.
 */
export const KEEP_DATABASE_SQL = `
  DO $socket$
  DECLARE item record;
  BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(724193001);
    IF (SELECT nspowner = 'pg_database_owner'::regrole FROM pg_catalog.pg_namespace WHERE nspname = 'public') THEN
      ALTER SCHEMA public OWNER TO postgres;
    END IF;
    FOR item IN SELECT datname FROM pg_catalog.pg_database WHERE datdba = 'postgres'::regrole
      AND (datname = pg_catalog.current_database() OR pg_catalog.starts_with(datname, pg_catalog.current_database() || '_before_'))
    LOOP
      EXECUTE pg_catalog.format('ALTER DATABASE %I OWNER TO supabase_admin', item.datname);
      EXECUTE pg_catalog.format('GRANT ALL ON DATABASE %I TO postgres WITH GRANT OPTION', item.datname);
    END LOOP;
  END
  $socket$;
`;

/** The setting is a list in one text, and the role is added to what is there */
export const reserveSql = (reserved: string) =>
  `ALTER SYSTEM SET supautils.reserved_memberships = '${[
    reserved,
    "pg_write_all_data",
  ]
    .filter(Boolean)
    .join(", ")
    .replace(/'/g, "''")}'`;

export const isReserved = (reserved: string) =>
  reserved
    .split(",")
    .map((role) => role.trim())
    .includes("pg_write_all_data");
