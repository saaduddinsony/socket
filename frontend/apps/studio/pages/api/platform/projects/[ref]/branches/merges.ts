import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { listMerges } from '@/lib/api/self-hosted/branching/branches'

// The merges of a project, newest first: what was changed, when, and the backup taken before

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    return res.status(200).json(await listMerges(req.query.ref as string))
  } catch (error: any) {
    const message = error?.message || 'Failed to list merges'
    return res.status(500).json({ message, error: { message } })
  }
}
