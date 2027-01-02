// What each project used on a day (UTC), for whoever runs this server.
//
// Requests and traffic are added up from the same counters as the charts, once a minute. Sizes
// and users are the last figure of the day. The days stay when a project is deleted.

import { increase, type MetricSample } from '../metrics'
import { API_SERVICES } from '../metrics.types'
import { query } from '../organization-limits'
import { type ProjectStack, runWithProjectStack } from '../project-stack'
import { executeQuery } from '../query'

export type UsageDay = {
  day: string
  project: string
  organization_id: number | null
  requests: number
  bytes_in: number
  bytes_out: number
  /** The largest size of the day */
  database_bytes: number
  files_bytes: number
  /** People who signed in within the 30 days before */
  monthly_users: number
  /** Minutes in which the project ran */
  minutes: number
}

type Counted = { project: string; requests: number; bytes_in: number; bytes_out: number; database_bytes: number }

let ready = false
const KEEP_DAYS = 400

/** What went through between two samples. Without an earlier one nothing is counted. */
export function countBetween(before: MetricSample | undefined, after: MetricSample): Counted[] {
  return Object.entries(after.projects ?? {}).map(([project, now]) => {
    const counted = { project, requests: 0, bytes_in: 0, bytes_out: 0, database_bytes: now.database?.sizeBytes ?? 0 }
    const earlier = before?.projects?.[project]?.api
    for (const service of earlier && now.api ? API_SERVICES : []) {
      const a = earlier![service]
      const b = now.api![service]
      if (!b) continue
      counted.requests += increase(a?.requests ?? 0, b.requests)
      counted.bytes_in += increase(a?.bytesIn ?? 0, b.bytesIn)
      counted.bytes_out += increase(a?.bytesOut ?? 0, b.bytesOut)
    }
    return counted
  })
}

async function ensureTable() {
  if (ready) return
  await query({
    query: `
      SELECT pg_advisory_xact_lock(hashtext('_socket_metadata'));
      CREATE SCHEMA IF NOT EXISTS _socket_metadata;
      CREATE TABLE IF NOT EXISTS _socket_metadata.project_usage_days (
        day DATE NOT NULL,
        project TEXT NOT NULL,
        organization_id INTEGER,
        requests BIGINT NOT NULL DEFAULT 0,
        bytes_in BIGINT NOT NULL DEFAULT 0,
        bytes_out BIGINT NOT NULL DEFAULT 0,
        database_bytes BIGINT NOT NULL DEFAULT 0,
        files_bytes BIGINT NOT NULL DEFAULT 0,
        monthly_users BIGINT NOT NULL DEFAULT 0,
        minutes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, project)
      );
      REVOKE ALL ON _socket_metadata.project_usage_days FROM PUBLIC, anon, authenticated;`,
  })
  ready = true
}

let last: MetricSample | undefined

/** The sample before this one, also after a restart of Studio. */
async function sampleBefore(): Promise<MetricSample | undefined> {
  if (last) return last
  const [row] = await query<{ sample: MetricSample }>({
    query: `SELECT sample FROM _socket_metadata.metric_samples ORDER BY at DESC OFFSET 1 LIMIT 1`,
  })
  return row?.sample
}

/** Called once a minute with the sample that was just stored. */
export async function addUsage(sample: MetricSample): Promise<void> {
  await ensureTable()
  const counted = countBetween(await sampleBefore().catch(() => undefined), sample)
  last = sample
  if (!counted.length) return
  await query({
    query: `
      INSERT INTO _socket_metadata.project_usage_days AS u
        (day, project, organization_id, requests, bytes_in, bytes_out, database_bytes, minutes)
      SELECT (now() AT TIME ZONE 'UTC')::date, c.project, p.organization_id, c.requests, c.bytes_in, c.bytes_out, c.database_bytes, 1
      FROM jsonb_to_recordset($1::jsonb)
        AS c(project TEXT, requests BIGINT, bytes_in BIGINT, bytes_out BIGINT, database_bytes BIGINT)
      LEFT JOIN _socket_metadata.projects p ON p.ref = c.project
      ON CONFLICT (day, project) DO UPDATE SET
        organization_id = excluded.organization_id,
        requests = u.requests + excluded.requests,
        bytes_in = u.bytes_in + excluded.bytes_in,
        bytes_out = u.bytes_out + excluded.bytes_out,
        database_bytes = greatest(u.database_bytes, excluded.database_bytes),
        minutes = u.minutes + 1`,
    parameters: [JSON.stringify(counted)],
  })
}

/** Called once an hour: these two read tables of the project. */
export async function measureFilesAndUsers(stacks: ProjectStack[]): Promise<void> {
  await ensureTable()
  const measured = await Promise.all(
    stacks.map(async (stack) => {
      const { data } = await runWithProjectStack(stack, () =>
        executeQuery<{ files: string; users: string }>({
          query: `SELECT
            (SELECT coalesce(sum((metadata->>'size')::bigint), 0) FROM storage.objects)::text AS files,
            (SELECT count(*) FROM auth.users WHERE last_sign_in_at > now() - interval '30 days')::text AS users`,
        })
      ).catch(() => ({ data: undefined }))
      return data?.[0] ? [{ project: stack.ref, files: data[0].files, users: data[0].users }] : []
    })
  )
  await query({
    query: `
      UPDATE _socket_metadata.project_usage_days u SET files_bytes = m.files, monthly_users = m.users
      FROM jsonb_to_recordset($1::jsonb) AS m(project TEXT, files BIGINT, users BIGINT)
      WHERE u.project = m.project AND u.day = (now() AT TIME ZONE 'UTC')::date`,
    parameters: [JSON.stringify(measured.flat())],
  })
  await query({
    query: `DELETE FROM _socket_metadata.project_usage_days WHERE day < now() - interval '${KEEP_DAYS} days'`,
  })
}

/** The days from `from` to `to`, both included. */
export async function readUsage(from: string, to: string): Promise<UsageDay[]> {
  await ensureTable()
  const rows = await query<Record<string, unknown>>({
    query: `SELECT day::text AS day, project, organization_id, requests::text, bytes_in::text, bytes_out::text,
              database_bytes::text, files_bytes::text, monthly_users::text, minutes
            FROM _socket_metadata.project_usage_days WHERE day BETWEEN $1::date AND $2::date ORDER BY day, project`,
    parameters: [from, to],
  })
  const number = (value: unknown) => Number(value)
  return rows.map((row) => ({
    day: String(row.day),
    project: String(row.project),
    organization_id: row.organization_id === null ? null : number(row.organization_id),
    requests: number(row.requests),
    bytes_in: number(row.bytes_in),
    bytes_out: number(row.bytes_out),
    database_bytes: number(row.database_bytes),
    files_bytes: number(row.files_bytes),
    monthly_users: number(row.monthly_users),
    minutes: number(row.minutes),
  }))
}
