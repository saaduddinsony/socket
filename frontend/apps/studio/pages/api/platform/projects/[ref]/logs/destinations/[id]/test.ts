import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { testLogDrain } from '@/lib/api/self-hosted/log-drains'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** POST: send one test line to the destination and say whether it took it. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  const id = req.query.id as string
  const failure = UUID.test(id) ? await testLogDrain(req.query.ref as string, id) : undefined
  if (failure === undefined) {
    return res.status(404).json({ error: { message: 'No such destination' } })
  }
  return res.status(200).json({ delivered: failure === null, error: failure })
}
