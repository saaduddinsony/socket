import { NextApiRequest, NextApiResponse } from 'next'

import { ClusterError, MAIN_SERVER_ID, reconnectServer } from '@/lib/api/self-hosted/cluster'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * POST `{ hub? }`: a new join command for a server, for one whose token ran out or that
 * has to be connected again. The key it held before stops working.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  res.setHeader('Cache-Control', 'no-store')
  const id = String(Array.isArray(req.query.id) ? req.query.id[0] : req.query.id)

  try {
    if (req.method !== 'POST') {
      res.setHeader('Allow', ['POST'])
      return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
    if (id === MAIN_SERVER_ID) throw new ClusterError(400, 'The main server does not join.')
    return res.status(200).json(await reconnectServer(id, req.body ?? {}))
  } catch (error) {
    const status = error instanceof ClusterError ? error.status : 500
    const message = error instanceof Error ? error.message : 'Something went wrong'
    return res.status(status).json({ message, error: { message } })
  }
}
