import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { createLogDrain, listLogDrains, LogDrainInputError } from '@/lib/api/self-hosted/log-drains'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** GET: where this project's logs are sent on to. POST: add a destination. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.method === 'GET')
      return res.status(200).json({ destinations: await listLogDrains(ref) })
    if (req.method === 'POST')
      return res.status(201).json(await createLogDrain(ref, req.body ?? {}))
  } catch (error) {
    const status = error instanceof LogDrainInputError ? 400 : 500
    return res.status(status).json({ error: { message: (error as Error).message } })
  }
  res.setHeader('Allow', ['GET', 'POST'])
  return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
}
