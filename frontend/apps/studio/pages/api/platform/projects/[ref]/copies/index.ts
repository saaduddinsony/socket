import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { ClusterError } from '@/lib/api/self-hosted/cluster'
import { createCopy, listCopies } from '@/lib/api/self-hosted/copies'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * The read copies of a project's database.
 * GET: the copies, how far each is behind right now, and the servers one could go to.
 * POST `{ server }`: make a copy on that server (`main` for this one).
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store')
  const ref = String(req.query.ref)
  try {
    if (req.method === 'GET') return res.status(200).json(await listCopies(ref))
    if (req.method === 'POST') {
      const server = req.body?.server
      if (typeof server !== 'string' || !server) {
        throw new ClusterError(400, 'Send "server": the server the copy goes to')
      }
      return res.status(201).json(await createCopy(ref, server))
    }
    res.setHeader('Allow', ['GET', 'POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    return failed(res, error)
  }
}

export function failed(res: NextApiResponse, error: unknown) {
  const status = error instanceof ClusterError ? error.status : 500
  const message = error instanceof Error ? error.message : 'Something went wrong'
  return res.status(status).json({ message, error: { message } })
}
