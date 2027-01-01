import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { handleWebhooksRequest } from '@/lib/api/self-hosted/platform-webhooks-api'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** Webhooks of one project. apiWrapper has turned the ID in the address into the internal one. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return handleWebhooksRequest(req, res, { scope: 'project', projectRef: req.query.ref as string })
}
