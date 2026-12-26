import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { executeQuery } from '@/lib/api/self-hosted/query'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

// Not with the read-only user, which cannot see what other connections do
async function query<T>(sql: string) {
  const { data, error } = await executeQuery<T>({ query: sql })
  if (error) throw error
  return data!
}

async function getConnections() {
  const [[stats], sessions] = await Promise.all([
    query(`SELECT
      count(*)::int AS total,
      current_setting('max_connections')::int AS max,
      count(*) FILTER (WHERE state = 'active')::int AS active,
      count(*) FILTER (WHERE state = 'idle')::int AS idle,
      count(*) FILTER (WHERE state = 'idle in transaction')::int AS "idleInTransaction",
      count(*) FILTER (WHERE cardinality(pg_blocking_pids(pid)) > 0)::int AS blocked,
      coalesce(
        to_char(max(now() - query_start) FILTER (WHERE state = 'active'), 'HH24:MI:SS'), '-'
      ) AS "longestRunning"
    FROM pg_stat_activity
    WHERE pid <> pg_backend_pid() AND backend_type = 'client backend'`),
    query<{ blockedBy: number | null }>(`SELECT
      pid,
      coalesce(state, 'idle') AS state,
      coalesce(query, '') AS query,
      coalesce(application_name, '') AS "applicationName",
      coalesce(usename, '') AS username,
      coalesce(to_char(now() - query_start, 'HH24:MI:SS'), '-') AS duration,
      (pg_blocking_pids(pid))[1] AS "blockedBy"
    FROM pg_stat_activity
    WHERE pid <> pg_backend_pid() AND backend_type = 'client backend'
    ORDER BY (state = 'active') DESC, query_start DESC NULLS LAST
    LIMIT 100`),
  ])
  const blocked = sessions.find((session) => session.blockedBy !== null)
  return {
    connections: {
      ...(stats as Record<string, unknown>),
      topBlocker: blocked ? `PID ${blocked.blockedBy}` : '-',
    },
    sessions,
  }
}

async function getSize() {
  const [[database], largestTables] = await Promise.all([
    query<{ bytes: string }>(`SELECT pg_database_size(current_database())::text AS bytes`),
    query<{ schema: string; name: string; id: number; bytes: string }>(`SELECT
      n.nspname AS schema,
      c.relname AS name,
      c.oid::int8 AS id,
      pg_total_relation_size(c.oid)::text AS bytes
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
      AND c.relkind IN ('r', 'm')
    ORDER BY pg_total_relation_size(c.oid) DESC
    LIMIT 12`),
  ])
  return {
    sizeBytes: Number(database.bytes),
    largestTables: largestTables.map((table) => ({
      ...table,
      bytes: Number(table.bytes),
    })),
  }
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const result = req.query.section === 'connections' ? await getConnections() : await getSize()
    return res.status(200).json(result)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return res.status(500).json({ error: { message: `Could not ask the database: ${message}` } })
  }
}
