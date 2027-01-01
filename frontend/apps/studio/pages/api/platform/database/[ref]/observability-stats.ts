import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { executeQuery } from '@/lib/api/self-hosted/query'
import { getSessions } from '@/lib/api/self-hosted/sessions'
import { seesData, WITHHELD } from '@/lib/api/self-hosted/team/withheld'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

// Not with the read-only user, which cannot see what other connections do
async function query<T>(sql: string) {
  const { data, error } = await executeQuery<T>({ query: sql })
  if (error) throw error
  return data!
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

/** The sessions, with the text of their queries for people who may run SQL */
async function getSessionsFor(req: NextApiRequest) {
  const answer = await getSessions()
  if (seesData(req)) return answer
  const sessions = answer.sessions.map((session) => ({
    ...session,
    query: session.query && WITHHELD,
  }))
  return { ...answer, sessions }
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const result = req.query.section === 'connections' ? await getSessionsFor(req) : await getSize()
    return res.status(200).json(result)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return res.status(500).json({ error: { message: `Could not ask the database: ${message}` } })
  }
}
