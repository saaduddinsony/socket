import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { LogsNotAvailableError, maskPersonal, queryLogs } from '@/lib/api/self-hosted/log-store'
import { readLogFilter } from '@/lib/api/self-hosted/log-store-request'
import { seesData } from '@/lib/api/self-hosted/team/withheld'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** GET: the newest log lines of this project that match, newest first. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  let filter
  try {
    filter = readLogFilter(req.query)
  } catch (error) {
    return res.status(400).json({ error: { message: (error as Error).message } })
  }
  try {
    const limit = Number(req.query.limit) || 100
    const lines = await queryLogs(filter, limit)
    // A view-only member (below Developer) sees the logs, but with addresses and e-mails masked,
    // as at Supabase, whatever the server's own PII setting. Developers and up see them as stored.
    const shown = seesData(req) ? lines : lines.map(maskPersonal)
    // Kept out of every cache: these lines can name users and addresses
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({ lines: shown, complete: lines.length < Math.min(limit, 1000) })
  } catch (error) {
    const status = error instanceof LogsNotAvailableError ? 503 : 500
    return res.status(status).json({ error: { message: (error as Error).message } })
  }
}
