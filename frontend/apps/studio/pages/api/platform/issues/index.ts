import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getAlertSettings } from '@/lib/api/self-hosted/alerts'
import { getHealthStatus } from '@/lib/api/self-hosted/health'
import { listIssues } from '@/lib/api/self-hosted/issues'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const PROJECT_REF = /^[a-z0-9-]{1,64}$/

/** GET ?project=<ref>: the problems of the server and of that project, the checks, and how alerts go out. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  const project = typeof req.query.project === 'string' ? req.query.project : 'default'
  if (!PROJECT_REF.test(project)) {
    return res.status(400).json({ error: { message: 'That is not a project ID' } })
  }
  res.setHeader('Cache-Control', 'no-store')
  try {
    const [issues, alerts] = await Promise.all([listIssues(project), getAlertSettings()])
    return res.status(200).json({ issues, alerts, status: getHealthStatus() })
  } catch (error) {
    return res.status(500).json({ error: { message: (error as Error).message } })
  }
}
