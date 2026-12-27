import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { AlertInputError, getAlertSettings, saveAlertSettings } from '@/lib/api/self-hosted/alerts'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** GET: where alerts go. PUT { webhookUrl, webhookHeaders?, emailTo }: change it. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.method === 'GET') return res.status(200).json(await getAlertSettings())
    if (req.method === 'PUT') return res.status(200).json(await saveAlertSettings(req.body ?? {}))
  } catch (error) {
    const status = error instanceof AlertInputError ? 400 : 500
    return res.status(status).json({ error: { message: (error as Error).message } })
  }
  res.setHeader('Allow', ['GET', 'PUT'])
  return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
}
