import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketProjectByRef } from '@/lib/api/self-hosted/metadata'
import { handleWebhooks } from '@/lib/api/self-hosted/platform-webhooks/handler'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const project = await getSocketProjectByRef(req.query.ref as string)
  if (!project) {
    const message = 'Project not found'
    return res.status(404).json({ message, error: { message } })
  }
  return handleWebhooks(req, res, { scope: 'project', projectRef: project.ref })
}
