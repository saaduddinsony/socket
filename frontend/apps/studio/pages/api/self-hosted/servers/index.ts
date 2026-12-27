import { NextApiRequest, NextApiResponse } from 'next'

import { addServer, ClusterError, listServers } from '@/lib/api/self-hosted/cluster'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * GET: every server of this Socket, the main one first, with measured health.
 * POST `{ name, location?, coordinates?, hub? }`: make room for a new server and return
 * the command it joins with. The command holds a token that works once, for 30 minutes,
 * and is not shown again.
 * Signed-in dashboard users only: proxy.ts checks the session before this runs.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  res.setHeader('Cache-Control', 'no-store')

  try {
    if (req.method === 'GET') return res.status(200).json(await listServers())
    if (req.method === 'POST') return res.status(201).json(await addServer(req.body ?? {}))
    res.setHeader('Allow', ['GET', 'POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    const status = error instanceof ClusterError ? error.status : 500
    const message = error instanceof Error ? error.message : 'Something went wrong'
    return res.status(status).json({ message, error: { message } })
  }
}
