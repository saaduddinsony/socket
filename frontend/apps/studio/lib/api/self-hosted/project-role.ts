// A person's SQL runs as `postgres`, the owner of the project's database and no superuser.
//
// That is the role Supabase gives a project's owner. It makes tables, policies, functions and
// extensions, and it cannot reach the server or the tables Socket and its services keep for
// themselves. SQL of Socket itself goes through `executeQuery` and stays with `supabase_admin`.

import { currentStack } from "./project-stack";
import {
  CRON_JOBS_SQL,
  HAND_OVER_SQL,
  isReserved,
  KEEP_DATABASE_SQL,
  PREPARE_SQL,
  reserveSql,
  REVOKE_WRITERS_SQL,
  STATUS_SQL,
  TAKE_CRON_JOBS_SQL,
} from "./project-role-sql";
import { executeQuery, type QueryOptions } from "./query";
import { PgMetaDatabaseError, type WrappedResult } from "./types";

type Status = {
  prepared: boolean;
  reserved: string;
  writers: boolean;
  owned: boolean;
  cron: boolean;
  ownsDatabase: boolean;
};

async function run<T>(query: string): Promise<T[]> {
  const { data, error } = await executeQuery<T>({ query });
  if (error) throw error;
  return data ?? [];
}

const readStatus = async () => (await run<Status>(STATUS_SQL))[0];

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the owner's role cannot give itself the right to write into every table */
async function reserve(status: Status): Promise<boolean> {
  if (isReserved(status.reserved)) return true;
  if (!status.reserved) return false;
  await run(reserveSql(status.reserved));
  await run("SELECT pg_catalog.pg_reload_conf()");
  for (let attempt = 0; attempt < 10; attempt++) {
    await pause(200);
    if (isReserved((await readStatus()).reserved)) return true;
  }
  return false;
}

const READY_FOR_MS = 30_000;
const shared = globalThis as unknown as {
  __socketProjectRole?: Map<string, { since: number; done: Promise<boolean> }>;
};
const ready = (shared.__socketProjectRole ??= new Map());

async function prepare(): Promise<boolean> {
  const status = await readStatus();
  if (!status) return false;
  if (!status.prepared) await run(PREPARE_SQL);
  const reserved = await reserve(status);
  if (reserved && status.writers) await run(REVOKE_WRITERS_SQL);
  if (status.ownsDatabase && currentStack().kind === "default")
    await run(KEEP_DATABASE_SQL);
  if (status.owned) await run(HAND_OVER_SQL);
  if (status.cron && (await run<{ found: boolean }>(CRON_JOBS_SQL))[0]?.found) {
    await run(TAKE_CRON_JOBS_SQL);
  }
  return reserved;
}

/**
 * Gets the current project's database ready for SQL of its owner, also after a restore of an
 * older backup. Tells whether it is.
 */
export function prepareProjectRole(now = Date.now()): Promise<boolean> {
  const key = currentStack().ref;
  const known = ready.get(key);
  if (known && now - known.since < READY_FOR_MS) return known.done;
  const done = prepare();
  const entry = { since: now, done };
  ready.set(key, entry);
  // Not ready, or an error: the next one tries again
  const forget = () => {
    if (ready.get(key) === entry) ready.delete(key);
  };
  done.then((ok) => ok || forget(), forget);
  return done;
}

/** After something new was made as a superuser: gives it to the owner of the project at once. */
export function handOverNow(): Promise<boolean> {
  ready.delete(currentStack().ref);
  return prepareProjectRole();
}

const NOT_READY =
  "The database is not ready for SQL of its owner yet. Socket prepares it, so try again in a minute.";

/**
 * Runs a person's SQL in the current project's database, as the owner of the project or, with
 * `readOnly`, as the login that can only read.
 */
export async function executeProjectSql<T = unknown>(
  options: Omit<QueryOptions, "asOwner">,
): Promise<WrappedResult<T[]>> {
  if (!options.readOnly) {
    try {
      if (!(await prepareProjectRole())) {
        return {
          data: undefined,
          error: new PgMetaDatabaseError(NOT_READY, "55000", 503, NOT_READY),
        };
      }
    } catch (error) {
      return {
        data: undefined,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }
  return executeQuery<T>({ ...options, asOwner: true });
}

const reported = new Set<string>();

/** The same for a job in the background, which only writes down what it could not do. */
export async function prepareProjectRoleInBackground(
  name: string,
): Promise<void> {
  if (await prepareProjectRole()) {
    reported.delete(name);
    return;
  }
  if (reported.has(name)) return;
  reported.add(name);
  console.warn(`Project ${name}: ${NOT_READY}`);
}

export function forgetProjectRoleForTests() {
  ready.clear();
  reported.clear();
}
