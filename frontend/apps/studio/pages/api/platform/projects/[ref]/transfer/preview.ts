import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { previewProjectTransfer } from '@/lib/api/self-hosted/project-transfer'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** What moving the project to the given organization would change. Changes nothing itself. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    return res
      .status(200)
      .json(
        await previewProjectTransfer(req.query.ref as string, req.body?.target_organization_slug)
      )
  } catch (error) {
    const message = (error as Error).message || 'The transfer could not be checked'
    return res.status(500).json({ message, error: { message } })
  }
}
