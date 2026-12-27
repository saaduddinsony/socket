import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { logsStatus, queryLogChart, queryLogServices } from '@/lib/api/self-hosted/log-store'
import { currentStack } from '@/lib/api/self-hosted/project-stack'
import { readLogFilter } from '@/lib/api/self-hosted/log-store-request'
import { seesData } from '@/lib/api/self-hosted/team/withheld'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * GET: whether logs are kept on this server and for how long, which services wrote
 * anything, and how many lines there were over time.
 */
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
  // The number of lines that hold a word tells what the lines say, so it goes with reading them
  if (filter.search?.trim() && !seesData(req)) {
    return res
      .status(403)
      .json({ error: { message: 'Searching the logs needs the Developer role for this project.' } })
  }
  res.setHeader('Cache-Control', 'no-store')
  const status = await logsStatus({ onJoinedServer: !!currentStack().serverId })
  if (!status.available)
    return res.status(200).json({ status, services: [], step: 60, buckets: [] })
  try {
    const [chart, services] = await Promise.all([queryLogChart(filter), queryLogServices(filter)])
    return res.status(200).json({ status, services, ...chart })
  } catch (error) {
    return res.status(500).json({ error: { message: (error as Error).message } })
  }
}
