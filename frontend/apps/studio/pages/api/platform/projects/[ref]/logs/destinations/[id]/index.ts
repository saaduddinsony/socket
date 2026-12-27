import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { deleteLogDrain, setLogDrainEnabled } from '@/lib/api/self-hosted/log-drains'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** PATCH { enabled }: pause or continue a destination. DELETE: remove it. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  const id = req.query.id as string
  const notFound = () => res.status(404).json({ error: { message: 'No such destination' } })
  if (!UUID.test(id)) return notFound()
  try {
    if (req.method === 'PATCH') {
      if (typeof req.body?.enabled !== 'boolean') {
        return res.status(400).json({ error: { message: 'Send { "enabled": true or false }' } })
      }
      const drain = await setLogDrainEnabled(ref, id, req.body.enabled)
      return drain ? res.status(200).json(drain) : notFound()
    }
    if (req.method === 'DELETE') {
      return (await deleteLogDrain(ref, id)) ? res.status(200).json({ id }) : notFound()
    }
  } catch (error) {
    return res.status(500).json({ error: { message: (error as Error).message } })
  }
  res.setHeader('Allow', ['PATCH', 'DELETE'])
  return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
}
