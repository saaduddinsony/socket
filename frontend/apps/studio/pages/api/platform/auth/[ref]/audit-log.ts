import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getAuditLog, parseAuditLogFilter } from '@/lib/api/self-hosted/auth-audit-log'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return methodNotAllowed(res, req.method, ['GET'])
  try {
    return res.status(200).json(await getAuditLog(parseAuditLogFilter(req.query)))
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
