import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  installStripeSync,
  stripeConnection,
  syncStripeNow,
  uninstallStripeSync,
} from '@/lib/api/self-hosted/integrations/stripe'
import { integrationProjectRef } from '@/lib/api/self-hosted/integrations/project'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

/** The Stripe Sync Engine of a project: its state, install, remove, copy again. */
export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const ref = integrationProjectRef(req)
    switch (req.method) {
      case 'GET':
        break
      case 'POST':
        if (req.body?.action === 'sync') await syncStripeNow()
        else await installStripeSync(req.body?.stripeSecretKey)
        break
      case 'DELETE':
        await uninstallStripeSync()
        break
      default:
        return methodNotAllowed(res, req.method, ['GET', 'POST', 'DELETE'])
    }
    return res.status(200).json(stripeConnection(ref))
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
