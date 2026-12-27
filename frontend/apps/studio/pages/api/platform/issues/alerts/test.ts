import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { sendTestAlert } from '@/lib/api/self-hosted/alerts'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** POST: send a test alert through the saved settings and say how it went. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    return res.status(200).json(await sendTestAlert())
  } catch (error) {
    return res.status(500).json({ error: { message: (error as Error).message } })
  }
}
