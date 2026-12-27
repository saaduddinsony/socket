import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { previewProjectTransfer } from '@/lib/api/self-hosted/project-transfer'

import { requireAdministratorOf } from '@/lib/api/self-hosted/team/request'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const target = req.body?.target_organization_slug
  if (typeof target !== 'string' || !target.trim()) {
    const message = 'Choose the organization to move the project to'
    return res.status(400).json({ message, error: { message } })
  }

  try {
    await requireAdministratorOf(req, target.trim())
    const preview = await previewProjectTransfer(req.query.ref as string, target.trim())
    return res.status(200).json(preview)
  } catch (error: any) {
    const message = error?.message || 'The project cannot be checked right now'
    const status = error instanceof TeamError ? error.status : 500
    return res.status(status).json({ message, error: { message } })
  }
}
