import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { dailyStats } from '@/lib/api/self-hosted/daily-stats'
import { getMetrics } from '@/lib/api/self-hosted/metrics'
import { ownStackRef } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const DATE = /^\d{4}-\d\d-\d\d$/

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ message: `Method ${req.method} Not Allowed` })
  }
  const { attribute, startDate, endDate } = req.query
  if (typeof attribute !== 'string') return res.status(400).json({ message: 'Which figure?' })
  const date = (value: unknown) => String(value).slice(0, 10)
  if (!DATE.test(date(startDate)) || !DATE.test(date(endDate))) {
    return res.status(400).json({ message: 'The first and the last day are dates' })
  }
  const { points } = await getMetrics('7d', ownStackRef())
  return res.status(200).json(dailyStats(points, attribute, date(startDate), date(endDate)))
}
