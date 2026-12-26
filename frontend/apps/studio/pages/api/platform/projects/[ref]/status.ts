import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { refreshSocketProjectStatus } from '@/lib/api/self-hosted/metadata'
import { ProvisionerError } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const result = await refreshSocketProjectStatus(req.query.ref as string)
    if (!result) return res.status(404).json({ error: { message: 'Project not found' } })
    return res.status(200).json(result)
  } catch (error: any) {
    const status = error instanceof ProvisionerError ? error.status : 500
    return res.status(status).json({ error: { message: error.message } })
  }
}
