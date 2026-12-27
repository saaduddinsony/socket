import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getMetrics } from '@/lib/api/self-hosted/metrics'
import { ownStackRef } from '@/lib/api/self-hosted/project-stack'
import { METRIC_RANGES, type MetricRange } from '@/lib/api/self-hosted/metrics.types'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const range = req.query.range ?? '60m'
  if (typeof range !== 'string' || !(range in METRIC_RANGES)) {
    return res.status(400).json({ error: { message: 'Unknown range' } })
  }

  try {
    return res.status(200).json(await getMetrics(range as MetricRange, ownStackRef()))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return res.status(500).json({ error: { message: `Could not read the metrics: ${message}` } })
  }
}
