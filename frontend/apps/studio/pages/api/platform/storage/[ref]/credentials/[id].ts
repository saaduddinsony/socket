import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'
import { deleteS3Key } from '@/lib/api/self-hosted/storage-config'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method !== 'DELETE') return methodNotAllowed(res, req.method, ['DELETE'])
    await deleteS3Key(String(req.query.id))
    return res.status(200).json({})
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
