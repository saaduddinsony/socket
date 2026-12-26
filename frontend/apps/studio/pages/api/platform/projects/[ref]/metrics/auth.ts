import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { METRIC_RANGES, type MetricRange } from '@/lib/api/self-hosted/metrics.types'
import { executeQuery } from '@/lib/api/self-hosted/query'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** Counts what people did, from Auth's own tables. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const range = req.query.range ?? '60m'
  if (typeof range !== 'string' || !(range in METRIC_RANGES)) {
    return res.status(400).json({ error: { message: 'Unknown range' } })
  }

  const { data, error } = await executeQuery({
    query: `
      WITH since AS (SELECT now() - make_interval(hours => $1::int) AS at)
      SELECT
        (SELECT count(*)::int FROM auth.users WHERE deleted_at IS NULL) AS "totalUsers",
        (SELECT count(*)::int FROM auth.users, since WHERE created_at >= since.at) AS "newUsers",
        (SELECT count(*)::int FROM auth.sessions, since WHERE created_at >= since.at) AS "signIns",
        (SELECT count(DISTINCT user_id)::int FROM auth.sessions, since
          WHERE coalesce(refreshed_at AT TIME ZONE 'UTC', created_at) >= since.at) AS "activeUsers",
        (SELECT count(*)::int FROM auth.users, since WHERE recovery_sent_at >= since.at) AS "passwordResets"`,
    parameters: [METRIC_RANGES[range as MetricRange].hours],
  })

  if (error) {
    return res.status(500).json({
      error: { message: `Could not read the Auth tables: ${error.message}` },
    })
  }
  return res.status(200).json(data![0])
}
