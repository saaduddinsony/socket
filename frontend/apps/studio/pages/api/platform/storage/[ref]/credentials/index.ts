import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'
import { createS3Key, listS3Keys } from '@/lib/api/self-hosted/storage-config'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json({ data: await listS3Keys() })
      case 'POST':
        return res.status(201).json(await createS3Key(req.body?.description))
      default:
        return methodNotAllowed(res, req.method, ['GET', 'POST'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
