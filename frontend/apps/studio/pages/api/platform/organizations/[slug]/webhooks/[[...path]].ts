import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketOrganizationBySlug } from '@/lib/api/self-hosted/metadata'
import { handleWebhooks } from '@/lib/api/self-hosted/platform-webhooks/handler'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const organization = await getSocketOrganizationBySlug(req.query.slug as string)
  if (!organization) {
    const message = 'Organization not found'
    return res.status(404).json({ message, error: { message } })
  }
  return handleWebhooks(req, res, {
    scope: 'organization',
    organizationId: Number(organization.id),
  })
}
