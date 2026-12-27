import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getRealtimeSettings, updateRealtimeSettings } from '@/lib/api/self-hosted/realtime-config'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json({ ...(await getRealtimeSettings()), connection_pool: null })
      case 'PATCH':
        return res
          .status(200)
          .json({ ...(await updateRealtimeSettings(req.body ?? {})), connection_pool: null })
      default:
        return methodNotAllowed(res, req.method, ['GET', 'PATCH'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
