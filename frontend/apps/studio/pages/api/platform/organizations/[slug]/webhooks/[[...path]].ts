import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketOrganizationBySlug } from '@/lib/api/self-hosted/metadata'
import { handleWebhooksRequest } from '@/lib/api/self-hosted/platform-webhooks-api'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** Webhooks of an organization: they hear about every project in it. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const organization = await getSocketOrganizationBySlug(req.query.slug as string)
  if (!organization) {
    const message = 'This organization does not exist'
    return res.status(404).json({ message, error: { message } })
  }
  return handleWebhooksRequest(req, res, {
    scope: 'organization',
    organizationId: organization.id,
  })
}
