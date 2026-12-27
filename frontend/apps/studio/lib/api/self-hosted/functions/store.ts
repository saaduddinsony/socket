// Server functions: where their files, secrets, schedules and logs are kept.
//
// Everything is in the default database, in `_socket_metadata`, whichever project a
// function belongs to. That makes a redeploy harmless and puts functions and secrets in
// every backup. The runtime container keeps nothing: it asks for `runtimeDocument` and
// unpacks the files into a cache of its own.

import { runWithDefaultStack } from "../project-stack";
import {
  executeQuery as executeProjectQuery,
  type QueryOptions,
} from "../query";
import {
  databaseMark,
  ensureServerKeys,
  jsonField,
  readSecret,
  recordIsGenuine,
  SERVER_KEYS_TABLE,
  signRecord,
  storeSecret,
} from "../server-keys";
import {
  assertCron,
  assertEntrypoint,
  assertFiles,
  assertSecretName,
  assertSecretValue,
  assertSlug,
  DEFAULT_ENTRYPOINT,
  FunctionInputError,
  MAX_SECRETS,
  nextDueTime,
  type FunctionFiles,
  type LogLine,
} from "./validate";

async function query<T = unknown>(options: QueryOptions): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() =>
    executeProjectQuery<T>(options),
  );
  if (error) throw error;
  return data ?? [];
}

export const LOG_RETENTION_DAYS = 7;
export const LOG_ROWS_PER_PROJECT = 20_000;

// The database the tables were prepared in, see `databaseMark`
let readyFor: string | null = null;

/** Additive and safe to repeat: an update runs it again on a server that has the tables */
export async function ensureFunctionTables(): Promise<void> {
  const mark = databaseMark();
  if (readyFor === mark) return;
  await query({
    query: `
      ${SERVER_KEYS_TABLE}

      CREATE TABLE IF NOT EXISTS _socket_metadata.functions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_ref text NOT NULL,
        slug text NOT NULL,
        name text NOT NULL,
        verify_jwt boolean NOT NULL DEFAULT true,
        entrypoint text NOT NULL DEFAULT 'index.ts',
        files jsonb NOT NULL DEFAULT '{}'::jsonb,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        -- What runs is signed by Studio, see server-keys.ts
        signature text,
        UNIQUE (project_ref, slug)
      );

      CREATE TABLE IF NOT EXISTS _socket_metadata.function_secrets (
        project_ref text NOT NULL,
        name text NOT NULL,
        value text NOT NULL, -- sealed
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (project_ref, name)
      );

      CREATE TABLE IF NOT EXISTS _socket_metadata.function_schedules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_ref text NOT NULL,
        slug text NOT NULL,
        cron text NOT NULL,
        body jsonb,
        enabled boolean NOT NULL DEFAULT true,
        last_run_at timestamptz,
        last_status integer,
        last_error text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS function_schedules_project
        ON _socket_metadata.function_schedules (project_ref, slug);

      CREATE TABLE IF NOT EXISTS _socket_metadata.function_logs (
        id bigserial PRIMARY KEY,
        project_ref text NOT NULL,
        slug text NOT NULL,
        at timestamptz NOT NULL DEFAULT now(),
        kind text NOT NULL DEFAULT 'log',
        level text NOT NULL DEFAULT 'info',
        message text NOT NULL DEFAULT '',
        status integer,
        duration_ms integer,
        execution_id text
      );
      CREATE INDEX IF NOT EXISTS function_logs_lookup
        ON _socket_metadata.function_logs (project_ref, slug, id DESC);

      -- Secrets and code: only Studio may read them
      REVOKE ALL ON _socket_metadata.functions, _socket_metadata.function_secrets,
        _socket_metadata.function_schedules, _socket_metadata.function_logs
        FROM postgres, service_role, anon, authenticated;
      REVOKE ALL ON SEQUENCE _socket_metadata.function_logs_id_seq FROM postgres, service_role;
    `,
  });
  await ensureServerKeys();
  readyFor = mark;
}

// ---------------------------------------------------------------------------
// Functions

type SignedFunction = {
  slug: string;
  verify_jwt: boolean;
  entrypoint: string;
  files: FunctionFiles;
};
const functionFields = (ref: string, row: SignedFunction) => [
  ref,
  row.slug,
  row.verify_jwt,
  row.entrypoint,
  jsonField(row.files),
];
const signFunction = (ref: string, row: SignedFunction) =>
  signRecord("function", functionFields(ref, row));

const secretPurpose = (ref: string, name: string) =>
  `function-secret:${ref}:${name}`;

export type FunctionSummary = {
  id: string;
  slug: string;
  name: string;
  verify_jwt: boolean;
  entrypoint: string;
  version: number;
  file_count: number;
  created_at: string;
  updated_at: string;
};

export type FunctionDetail = FunctionSummary & { files: FunctionFiles };

const SUMMARY_COLUMNS = `id, slug, name, verify_jwt, entrypoint, version,
  (SELECT count(*)::int FROM jsonb_object_keys(files)) AS file_count, created_at, updated_at`;

export async function listFunctions(ref: string): Promise<FunctionSummary[]> {
  await ensureFunctionTables();
  return query<FunctionSummary>({
    query: `SELECT ${SUMMARY_COLUMNS} FROM _socket_metadata.functions
            WHERE project_ref = $1 ORDER BY lower(name), slug`,
    parameters: [ref],
  });
}

export async function getFunction(
  ref: string,
  slug: string,
): Promise<FunctionDetail | null> {
  await ensureFunctionTables();
  const [row] = await query<FunctionDetail>({
    query: `SELECT ${SUMMARY_COLUMNS}, files FROM _socket_metadata.functions
            WHERE project_ref = $1 AND slug = $2`,
    parameters: [ref, slug],
  });
  return row ?? null;
}

export type FunctionInput = {
  slug?: unknown;
  name?: unknown;
  verify_jwt?: unknown;
  entrypoint?: unknown;
  files?: unknown;
};

function assertName(name: unknown, fallback: string): string {
  if (name === undefined || name === null || name === "") return fallback;
  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    name.length > 120
  ) {
    throw new FunctionInputError("A display name has up to 120 characters");
  }
  return name.trim();
}

export class FunctionExistsError extends FunctionInputError {
  constructor(slug: string) {
    super(`There is already a function "${slug}"`);
  }
}

export async function createFunction(
  ref: string,
  input: FunctionInput,
): Promise<FunctionDetail> {
  await ensureFunctionTables();
  const slug = assertSlug(input.slug);
  const entrypoint = assertEntrypoint(input.entrypoint);
  const files = assertFiles(input.files, entrypoint);
  const rows = await query<{ slug: string }>({
    query: `INSERT INTO _socket_metadata.functions (project_ref, slug, name, verify_jwt, entrypoint, files, signature)
            VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
            ON CONFLICT (project_ref, slug) DO NOTHING
            RETURNING slug`,
    parameters: [
      ref,
      slug,
      assertName(input.name, slug),
      input.verify_jwt !== false,
      entrypoint,
      JSON.stringify(files),
      signFunction(ref, {
        slug,
        verify_jwt: input.verify_jwt !== false,
        entrypoint,
        files,
      }),
    ],
  });
  if (rows.length === 0) throw new FunctionExistsError(slug);
  return (await getFunction(ref, slug))!;
}

/**
 * Changes what is sent and keeps the rest. New files or a new start file make a new
 * version, which the runtime starts a fresh worker for.
 */
export async function updateFunction(
  ref: string,
  slug: string,
  input: FunctionInput,
): Promise<FunctionDetail | null> {
  const current = await getFunction(ref, slug);
  if (!current) return null;

  const entrypoint =
    input.entrypoint === undefined
      ? current.entrypoint
      : assertEntrypoint(input.entrypoint);
  const files =
    input.files === undefined && input.entrypoint === undefined
      ? current.files
      : assertFiles(input.files ?? current.files, entrypoint);
  const verifyJwt =
    typeof input.verify_jwt === "boolean"
      ? input.verify_jwt
      : current.verify_jwt;
  const codeChanged =
    entrypoint !== current.entrypoint ||
    JSON.stringify(files) !== JSON.stringify(current.files);

  await query({
    query: `UPDATE _socket_metadata.functions
            SET name = $3, verify_jwt = $4, entrypoint = $5, files = $6::jsonb,
                version = version + $7, updated_at = now(), signature = $8
            WHERE project_ref = $1 AND slug = $2`,
    parameters: [
      ref,
      slug,
      assertName(input.name, current.name),
      verifyJwt,
      entrypoint,
      JSON.stringify(files),
      codeChanged ? 1 : 0,
      signFunction(ref, { slug, verify_jwt: verifyJwt, entrypoint, files }),
    ],
  });
  return getFunction(ref, slug);
}

/** Removes a function with its schedules. Its log lines age out on their own. */
export async function deleteFunction(
  ref: string,
  slug: string,
): Promise<boolean> {
  await ensureFunctionTables();
  const rows = await query<{ slug: string }>({
    query: `WITH gone AS (
              DELETE FROM _socket_metadata.function_schedules WHERE project_ref = $1 AND slug = $2
            )
            DELETE FROM _socket_metadata.functions WHERE project_ref = $1 AND slug = $2
            RETURNING slug`,
    parameters: [ref, slug],
  });
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Secrets

export type SecretSummary = { name: string; updated_at: string };

/** Names only. A value is never sent back to the dashboard. */
export async function listSecrets(ref: string): Promise<SecretSummary[]> {
  await ensureFunctionTables();
  return query<SecretSummary>({
    query: `SELECT name, updated_at FROM _socket_metadata.function_secrets
            WHERE project_ref = $1 ORDER BY name`,
    parameters: [ref],
  });
}

export async function setSecrets(
  ref: string,
  input: unknown,
): Promise<SecretSummary[]> {
  await ensureFunctionTables();
  if (!Array.isArray(input) || input.length === 0) {
    throw new FunctionInputError(
      'Send the secrets as [{ "name": "...", "value": "..." }]',
    );
  }
  const secrets = new Map<string, string>();
  for (const item of input) {
    const name = assertSecretName((item as { name?: unknown })?.name);
    secrets.set(
      name,
      assertSecretValue(name, (item as { value?: unknown })?.value),
    );
  }
  const existing = await listSecrets(ref);
  const total = new Set([
    ...existing.map((secret) => secret.name),
    ...secrets.keys(),
  ]).size;
  if (total > MAX_SECRETS) {
    throw new FunctionInputError(
      `A project can have up to ${MAX_SECRETS} secrets`,
    );
  }
  await query({
    query: `INSERT INTO _socket_metadata.function_secrets (project_ref, name, value)
            SELECT $1, item->>'name', item->>'value' FROM jsonb_array_elements($2::jsonb) AS item
            ON CONFLICT (project_ref, name)
            DO UPDATE SET value = excluded.value, updated_at = now()`,
    parameters: [
      ref,
      JSON.stringify(
        [...secrets.entries()].map(([name, value]) => ({
          name,
          value: storeSecret(value, secretPurpose(ref, name)),
        })),
      ),
    ],
  });
  return listSecrets(ref);
}

export async function deleteSecrets(
  ref: string,
  names: unknown,
): Promise<SecretSummary[]> {
  await ensureFunctionTables();
  if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) {
    throw new FunctionInputError(
      "Send the names of the secrets to remove as a list",
    );
  }
  await query({
    query: `DELETE FROM _socket_metadata.function_secrets
            WHERE project_ref = $1 AND name IN (SELECT jsonb_array_elements_text($2::jsonb))`,
    parameters: [ref, JSON.stringify(names)],
  });
  return listSecrets(ref);
}

/**
 * Gives a copy of a project the functions, secrets and schedules of the project it was made
 * of. All of them or none. Schedules arrive switched off: they would do the work twice.
 */
export async function copyFunctions(from: string, to: string): Promise<void> {
  const { functions, secrets } = await runtimeDocument(from);
  const names = await listFunctions(from);
  await query({
    query: `
      WITH code AS (
        INSERT INTO _socket_metadata.functions
          (project_ref, slug, name, verify_jwt, entrypoint, files, signature)
        SELECT $2, f->>'slug', f->>'name', (f->>'verify_jwt')::boolean, f->>'entrypoint',
               f->'files', f->>'signature'
        FROM jsonb_array_elements($3::jsonb) AS f
        ON CONFLICT (project_ref, slug) DO NOTHING
      ), secrets AS (
        INSERT INTO _socket_metadata.function_secrets (project_ref, name, value)
        SELECT $2, s->>'name', s->>'value' FROM jsonb_array_elements($4::jsonb) AS s
        ON CONFLICT (project_ref, name) DO NOTHING
      )
      INSERT INTO _socket_metadata.function_schedules (project_ref, slug, cron, body, enabled)
      SELECT $2, slug, cron, body, FALSE
      FROM _socket_metadata.function_schedules WHERE project_ref = $1`,
    parameters: [
      from,
      to,
      JSON.stringify(
        functions.map((row) => ({
          ...row,
          name: names.find(({ slug }) => slug === row.slug)?.name ?? row.slug,
          signature: signFunction(to, row),
        })),
      ),
      JSON.stringify(
        Object.entries(secrets).map(([name, value]) => ({
          name,
          value: storeSecret(value, secretPurpose(to, name)),
        })),
      ),
    ],
  });
}

/** Everything kept for a project that is deleted for good: code, secrets, schedules and logs. */
export async function deleteFunctionsOf(ref: string): Promise<void> {
  if (ref === "default") return;
  await ensureFunctionTables();
  await query({
    query: `
      WITH code AS (DELETE FROM _socket_metadata.functions WHERE project_ref = $1),
           secrets AS (DELETE FROM _socket_metadata.function_secrets WHERE project_ref = $1),
           schedules AS (DELETE FROM _socket_metadata.function_schedules WHERE project_ref = $1)
      DELETE FROM _socket_metadata.function_logs WHERE project_ref = $1`,
    parameters: [ref],
  });
}

// ---------------------------------------------------------------------------
// What the runtime container asks for

export type RuntimeDocument = {
  etag: string;
  project: string;
  functions: {
    slug: string;
    version: number;
    verify_jwt: boolean;
    entrypoint: string;
    files: FunctionFiles;
  }[];
  secrets: Record<string, string>;
};

/** Changes whenever a function's code or settings, or any secret, changes */
export async function runtimeEtag(ref: string): Promise<string> {
  await ensureFunctionTables();
  const [row] = await query<{ etag: string }>({
    query: `SELECT md5(
              coalesce((SELECT string_agg(slug || ':' || version || ':' || verify_jwt || ':' || entrypoint, ',' ORDER BY slug)
                        FROM _socket_metadata.functions WHERE project_ref = $1), '')
              || '|' ||
              coalesce((SELECT string_agg(name || '=' || md5(value), ',' ORDER BY name)
                        FROM _socket_metadata.function_secrets WHERE project_ref = $1), '')
            ) AS etag`,
    parameters: [ref],
  });
  return row.etag;
}

export async function runtimeDocument(
  ref: string,
  etag?: string,
): Promise<RuntimeDocument> {
  const [functions, secrets] = await Promise.all([
    query<RuntimeDocument["functions"][number] & { signature: string | null }>({
      query: `SELECT slug, version, verify_jwt, entrypoint, files, signature FROM _socket_metadata.functions
              WHERE project_ref = $1 ORDER BY slug`,
      parameters: [ref],
    }),
    query<{ name: string; value: string }>({
      query: `SELECT name, value FROM _socket_metadata.function_secrets WHERE project_ref = $1`,
      parameters: [ref],
    }),
  ]);
  return {
    etag: etag ?? (await runtimeEtag(ref)),
    project: ref,
    functions: functions.flatMap(({ signature, ...row }) => {
      if (recordIsGenuine(signature, "function", functionFields(ref, row)))
        return [row];
      console.warn(
        `Function ${row.slug} was not saved by this dashboard and does not run`,
      );
      return [];
    }),
    secrets: Object.fromEntries(
      secrets.flatMap(({ name, value }) => {
        const secret = readSecret(value, secretPurpose(ref, name));
        return secret === undefined ? [] : [[name, secret]];
      }),
    ),
  };
}

// ---------------------------------------------------------------------------
// Logs

export type StoredLogLine = Omit<LogLine, "slug"> & {
  id: string;
  slug: string;
};

const shared = globalThis as unknown as { __socketFunctionLogsPruned?: number };
const PRUNE_EVERY_MS = 10 * 60 * 1000;

export async function appendLogs(
  ref: string,
  lines: LogLine[],
): Promise<number> {
  if (lines.length === 0) return 0;
  await ensureFunctionTables();
  await query({
    query: `INSERT INTO _socket_metadata.function_logs
              (project_ref, slug, at, kind, level, message, status, duration_ms, execution_id)
            SELECT $1, line->>'slug', (line->>'at')::timestamptz, line->>'kind', line->>'level',
                   line->>'message', (line->>'status')::int, (line->>'duration_ms')::int,
                   line->>'execution_id'
            FROM jsonb_array_elements($2::jsonb) AS line`,
    parameters: [ref, JSON.stringify(lines)],
  });

  const now = Date.now();
  if (now - (shared.__socketFunctionLogsPruned ?? 0) > PRUNE_EVERY_MS) {
    shared.__socketFunctionLogsPruned = now;
    pruneLogs().catch((error) =>
      console.error("Could not remove old function logs:", error),
    );
  }
  return lines.length;
}

/** Keeps a week of lines and at most 20,000 per project */
export async function pruneLogs(): Promise<void> {
  await query({
    query: `DELETE FROM _socket_metadata.function_logs
            WHERE at < now() - make_interval(days => ${LOG_RETENTION_DAYS});
            DELETE FROM _socket_metadata.function_logs AS old
            USING (
              SELECT project_ref, id FROM (
                SELECT project_ref, id,
                       row_number() OVER (PARTITION BY project_ref ORDER BY id DESC) AS position
                FROM _socket_metadata.function_logs
              ) AS numbered WHERE position = ${LOG_ROWS_PER_PROJECT}
            ) AS edge
            WHERE old.project_ref = edge.project_ref AND old.id < edge.id`,
  });
}

export type LogFilter = {
  /** Only lines older than this id, for the next page */
  before?: string;
  limit?: number;
  level?: string;
  kind?: string;
  search?: string;
};

export async function readLogs(
  ref: string,
  slug: string | null,
  filter: LogFilter = {},
): Promise<StoredLogLine[]> {
  await ensureFunctionTables();
  const limit = Math.min(Math.max(Number(filter.limit) || 100, 1), 500);
  const before = /^\d+$/.test(filter.before ?? "") ? filter.before! : null;
  const levels = ["debug", "info", "warning", "error"];
  const level = levels.includes(filter.level ?? "") ? filter.level! : null;
  const kinds = ["log", "request", "boot", "shutdown", "error"];
  const kind = kinds.includes(filter.kind ?? "") ? filter.kind! : null;
  const search =
    typeof filter.search === "string" && filter.search.trim()
      ? filter.search.trim()
      : null;
  return query<StoredLogLine>({
    query: `SELECT id::text, slug, at, kind, level, message, status, duration_ms, execution_id
            FROM _socket_metadata.function_logs
            WHERE project_ref = $1
              AND ($2::text IS NULL OR slug = $2)
              AND ($3::bigint IS NULL OR id < $3::bigint)
              AND ($4::text IS NULL OR level = $4)
              AND ($5::text IS NULL OR kind = $5)
              AND ($6::text IS NULL OR position(lower($6) in lower(message)) > 0)
            ORDER BY id DESC LIMIT ${limit}`,
    parameters: [ref, slug, before, level, kind, search],
  });
}

export type FunctionStats = {
  slug: string;
  requests: number;
  errors: number;
  average_ms: number | null;
  last_request_at: string | null;
};

/** Requests of the last 24 hours, counted from the log */
export async function functionStats(ref: string): Promise<FunctionStats[]> {
  await ensureFunctionTables();
  return query<FunctionStats>({
    query: `SELECT slug,
                   count(*)::int AS requests,
                   count(*) FILTER (WHERE status >= 500)::int AS errors,
                   round(avg(duration_ms))::int AS average_ms,
                   max(at) AS last_request_at
            FROM _socket_metadata.function_logs
            WHERE project_ref = $1 AND kind = 'request' AND at > now() - interval '24 hours'
            GROUP BY slug`,
    parameters: [ref],
  });
}

export type HourlyStats = {
  hour: string;
  slug: string;
  requests: number;
  errors: number;
};

export async function hourlyStats(ref: string): Promise<HourlyStats[]> {
  await ensureFunctionTables();
  return query<HourlyStats>({
    query: `SELECT date_trunc('hour', at) AS hour, slug, count(*)::int AS requests,
                   count(*) FILTER (WHERE status >= 500)::int AS errors
            FROM _socket_metadata.function_logs
            WHERE project_ref = $1 AND kind = 'request' AND at > now() - interval '24 hours'
            GROUP BY 1, 2 ORDER BY 1`,
    parameters: [ref],
  });
}

// ---------------------------------------------------------------------------
// Schedules

export type FunctionSchedule = {
  id: string;
  project_ref: string;
  slug: string;
  cron: string;
  body: unknown;
  enabled: boolean;
  last_run_at: string | null;
  last_status: number | null;
  last_error: string | null;
  created_at: string;
  /** Worked out when read, not stored */
  next_run_at?: string | null;
};

const SCHEDULE_COLUMNS = `id, project_ref, slug, cron, body, enabled, last_run_at, last_status, last_error, created_at`;
export const MAX_SCHEDULES_PER_FUNCTION = 20;

const withNextRun = (
  schedule: FunctionSchedule,
  now = new Date(),
): FunctionSchedule => ({
  ...schedule,
  next_run_at: schedule.enabled
    ? (nextDueTime(schedule.cron, now)?.toISOString() ?? null)
    : null,
});

export async function listSchedules(
  ref: string,
  slug?: string,
): Promise<FunctionSchedule[]> {
  await ensureFunctionTables();
  const rows = await query<FunctionSchedule>({
    query: `SELECT ${SCHEDULE_COLUMNS} FROM _socket_metadata.function_schedules
            WHERE project_ref = $1 AND ($2::text IS NULL OR slug = $2) ORDER BY created_at`,
    parameters: [ref, slug ?? null],
  });
  return rows.map((row) => withNextRun(row));
}

function assertBody(body: unknown): string | null {
  if (body === undefined || body === null || body === "") return null;
  const text = JSON.stringify(body);
  if (text.length > 64 * 1024)
    throw new FunctionInputError("The request body is larger than 64 KB");
  return text;
}

export async function createSchedule(
  ref: string,
  slug: string,
  input: { cron?: unknown; body?: unknown; enabled?: unknown },
): Promise<FunctionSchedule> {
  const fn = await getFunction(ref, slug);
  if (!fn) throw new FunctionInputError(`There is no function "${slug}"`);
  const cron = assertCron(input.cron);
  const existing = await listSchedules(ref, slug);
  if (existing.length >= MAX_SCHEDULES_PER_FUNCTION) {
    throw new FunctionInputError(
      `A function can have up to ${MAX_SCHEDULES_PER_FUNCTION} schedules`,
    );
  }
  const [row] = await query<FunctionSchedule>({
    query: `INSERT INTO _socket_metadata.function_schedules (project_ref, slug, cron, body, enabled)
            VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING ${SCHEDULE_COLUMNS}`,
    parameters: [
      ref,
      slug,
      cron,
      assertBody(input.body),
      input.enabled !== false,
    ],
  });
  return withNextRun(row);
}

export async function updateSchedule(
  ref: string,
  id: string,
  input: { cron?: unknown; body?: unknown; enabled?: unknown },
): Promise<FunctionSchedule | null> {
  await ensureFunctionTables();
  const cron = input.cron === undefined ? null : assertCron(input.cron);
  const [row] = await query<FunctionSchedule>({
    // A schedule that is switched on again starts counting from now, not from its last run
    query: `UPDATE _socket_metadata.function_schedules
            SET cron = coalesce($3, cron),
                body = CASE WHEN $4::boolean THEN $5::jsonb ELSE body END,
                last_run_at = CASE WHEN $6::boolean IS TRUE AND NOT enabled THEN now() ELSE last_run_at END,
                enabled = coalesce($6::boolean, enabled)
            WHERE project_ref = $1 AND id::text = $2 RETURNING ${SCHEDULE_COLUMNS}`,
    parameters: [
      ref,
      id,
      cron,
      input.body !== undefined,
      input.body === undefined ? null : assertBody(input.body),
      typeof input.enabled === "boolean" ? input.enabled : null,
    ],
  });
  return row ? withNextRun(row) : null;
}

export async function deleteSchedule(
  ref: string,
  id: string,
): Promise<boolean> {
  await ensureFunctionTables();
  const rows = await query<{ id: string }>({
    query: `DELETE FROM _socket_metadata.function_schedules
            WHERE project_ref = $1 AND id::text = $2 RETURNING id`,
    parameters: [ref, id],
  });
  return rows.length > 0;
}

/** Every schedule that is switched on, of every project: what the scheduler walks through */
export async function listEnabledSchedules(): Promise<FunctionSchedule[]> {
  await ensureFunctionTables();
  return query<FunctionSchedule>({
    query: `SELECT ${SCHEDULE_COLUMNS} FROM _socket_metadata.function_schedules WHERE enabled`,
  });
}

/**
 * Marks a run as started and says whether this caller got it. Two ticks that overlap
 * cannot both start the same run.
 */
export async function claimScheduleRun(
  id: string,
  seenLastRun: string | null,
): Promise<boolean> {
  const rows = await query<{ id: string }>({
    query: `UPDATE _socket_metadata.function_schedules SET last_run_at = now()
            WHERE id::text = $1 AND enabled AND last_run_at IS NOT DISTINCT FROM $2::timestamptz
            RETURNING id`,
    parameters: [id, seenLastRun],
  });
  return rows.length > 0;
}

export async function recordScheduleResult(
  id: string,
  status: number | null,
  error: string | null,
): Promise<void> {
  await query({
    query: `UPDATE _socket_metadata.function_schedules SET last_status = $2, last_error = $3
            WHERE id::text = $1`,
    parameters: [id, status, error ? error.slice(0, 500) : null],
  });
}

export { DEFAULT_ENTRYPOINT };
