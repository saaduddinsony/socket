import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { stopSession } from '@/lib/api/self-hosted/sessions'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return methodNotAllowed(res, req.method, ['POST'])
  try {
    return res.status(200).json(await stopSession(req.body ?? {}))
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
