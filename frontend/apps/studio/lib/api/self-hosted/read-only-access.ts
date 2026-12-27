// Before SQL of somebody who may only read runs in a project's database.
//
// Older versions put the project's own sign-in secret into the settings of its database,
// where every login can read it, and whoever has the secret can do more than read. Nothing
// of Socket needs it there. It is taken out once, unless the project's own SQL uses it; then
// that SQL has to change first, and until it has, read-only SQL is refused.

import { currentStack, runWithDefaultStack } from "./project-stack";
import { executeQuery } from "./query";

export class ReadOnlyAccessError extends Error {
  /** For answers in the shape of the management API */
  status = 409;
}

const SETTING = "app.settings.jwt_secret";

/** Whether the login that runs read-only SQL can see the secret, asked as that login */
const IS_VISIBLE = `
  SELECT coalesce(current_setting('${SETTING}', true), '') <> ''
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_db_role_setting s, unnest(s.setconfig) AS entry
        WHERE entry ~ '^(app\\.settings|pgrst)\\.jwt_secret=.'
      ) AS visible
`;

/** Everything of the project that reads a setting of this kind, by name */
const USED_BY = (hasCron: boolean) => `
  WITH found AS (
    SELECT format('function %s.%s', n.nspname, p.proname) AS name,
           p.prosrc || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '') AS text
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', '_socket_auth')
    UNION ALL
    SELECT format('view %s.%s', n.nspname, c.relname), pg_catalog.pg_get_viewdef(c.oid)
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    UNION ALL
    SELECT format('policy "%s" on %s.%s', policyname, schemaname, tablename),
           coalesce(qual, '') || ' ' || coalesce(with_check, '')
    FROM pg_catalog.pg_policies
    UNION ALL
    SELECT format('a default of %s', d.adrelid::regclass), pg_catalog.pg_get_expr(d.adbin, d.adrelid)
    FROM pg_catalog.pg_attrdef d
    UNION ALL
    SELECT format('trigger %s on %s', t.tgname, t.tgrelid::regclass), pg_catalog.pg_get_triggerdef(t.oid)
    FROM pg_catalog.pg_trigger t WHERE NOT t.tgisinternal
    ${hasCron ? `UNION ALL SELECT format('scheduled job %s', coalesce(jobname, jobid::text)), command FROM cron.job` : ""}
  )
  -- Names of settings can be put together from parts, so any use of this kind counts
  SELECT DISTINCT name FROM found
  WHERE replace(text, 'app.settings.jwt_exp', '') LIKE '%app.settings%'
  ORDER BY name LIMIT 6
`;

const TAKE_OUT = `
  DO $socket$
  DECLARE kept record;
  BEGIN
    -- Also of the data kept from before a restore: every database shows the settings of all
    FOR kept IN SELECT datname FROM pg_catalog.pg_database LOOP
      EXECUTE format('ALTER DATABASE %I RESET "${SETTING}"', kept.datname);
    END LOOP;
    -- The statistics of the table hold samples of what was in it
    ANALYZE pg_catalog.pg_db_role_setting;
    -- Open sessions keep the settings they began with
    PERFORM pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_catalog.pg_backend_pid()
      AND (usename = 'supabase_read_only_user' OR usename LIKE 'cli\\_login\\_%');
  END
  $socket$;
`;

async function run<T>(query: string, readOnly = false): Promise<T[]> {
  const { data, error } = await executeQuery<T>({ query, readOnly });
  if (error) throw error;
  return data ?? [];
}

const isVisible = async () =>
  (await run<{ visible: boolean }>(IS_VISIBLE, true))[0]?.visible !== false;

/** What of the project's own SQL needs the setting. Empty when it was taken out. */
async function takeOut(): Promise<string[]> {
  const [{ cron }] = await run<{ cron: boolean }>(
    `SELECT to_regclass('cron.job') IS NOT NULL AS cron`,
  );
  const users = await run<{ name: string }>(USED_BY(cron));
  if (users.length === 0) await run(TAKE_OUT);
  return users.map((user) => user.name);
}

/** Whether the data API got the keys of third-party auth providers, see third-party-auth.sql.ts */
const hasProviders = async () =>
  (
    await run<{ has: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s, unnest(s.setconfig) AS entry
         WHERE entry LIKE 'pgrst.jwt_secret=%') AS has`
    )
  )[0]?.has === true

const SAFE_FOR_MS = 30_000;
const safeSince = new Map<string, number>();
const reported = new Set<string>();

/**
 * Prepares the current project's database for read-only SQL. Returns why it must not run yet,
 * or null.
 */
export async function prepareReadOnlyAccess(
  now = Date.now(),
): Promise<string | null> {
  const key = currentStack().ref;
  if (now - (safeSince.get(key) ?? 0) < SAFE_FOR_MS) return null;
  if (!(await isVisible())) {
    safeSince.set(key, now);
    return null;
  }
  const users = await takeOut();
  if (users.length === 0 && !(await isVisible())) {
    safeSince.set(key, now);
    return null;
  }
  if (users.length === 0 && (await hasProviders())) {
    return 'Read-only SQL is off for this project, because it accepts the sign-in tokens of another provider. The data API then needs a secret in its settings that a read-only login could see. Remove the provider under Authentication > Third-party auth to use read-only SQL.'
  }
  return users.length > 0
    ? `Read-only SQL is off for this project, because its own SQL reads "app.settings" (${users.join(", ")}) and a read-only login could read the same. Keep that value in Vault instead, then try again.`
    : "Read-only SQL is off for this project at the moment, because its database settings hold a secret. Try again in a minute.";
}

/** Throws when read-only SQL must not run in the current project's database. */
export async function assertReadOnlyAccess(): Promise<void> {
  const problem = await prepareReadOnlyAccess();
  if (problem) throw new ReadOnlyAccessError(problem);
}

/** The same for a job in the background, which only writes down what it could not do. */
export async function prepareReadOnlyAccessInBackground(
  name: string,
): Promise<void> {
  const problem = await prepareReadOnlyAccess();
  if (!problem || reported.has(name)) return;
  reported.add(name);
  console.warn(`Project ${name}: ${problem}`);
}

export const prepareDefaultProject = () =>
  runWithDefaultStack(() => prepareReadOnlyAccessInBackground("default"));

export function forgetReadOnlyAccessForTests() {
  safeSince.clear();
  reported.clear();
}
