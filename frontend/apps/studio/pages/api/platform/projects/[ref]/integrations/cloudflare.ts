import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  cloudflareConnection,
  connectCloudflare,
  purgeCloudflare,
  removeCloudflare,
} from '@/lib/api/self-hosted/integrations/cloudflare'
import { integrationProjectRef } from '@/lib/api/self-hosted/integrations/project'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

/**
 * A project's Cloudflare cache.
 *
 * GET                               whether a token is saved and which zone (never the token)
 * POST { action: 'connect', zone, token }   save the token after checking it reaches the zone
 * POST { action: 'purge' }          clear the whole cache of the saved zone
 * DELETE                            forget the token
 */
export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const ref = integrationProjectRef(req)
    switch (req.method) {
      case 'GET':
        return res.status(200).json(cloudflareConnection(ref))
      case 'POST':
        if (req.body?.action === 'purge') {
          return res.status(200).json(await purgeCloudflare(ref))
        }
        return res
          .status(200)
          .json(await connectCloudflare(ref, { zone: req.body?.zone, token: req.body?.token }))
      case 'DELETE':
        return res.status(200).json(removeCloudflare(ref))
      default:
        return methodNotAllowed(res, req.method, ['GET', 'POST', 'DELETE'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
