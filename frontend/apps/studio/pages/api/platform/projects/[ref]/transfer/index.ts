import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { ProjectTransferError, transferProject } from '@/lib/api/self-hosted/project-transfer'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    const moved = await transferProject(req.query.ref as string, req.body?.target_organization_slug)
    return res.status(200).json(moved)
  } catch (error) {
    const status = error instanceof ProjectTransferError ? error.status : 500
    const message = (error as Error).message || 'The project could not be moved'
    return res.status(status).json({ message, error: { message } })
  }
}
