import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { SettingsError } from '@/lib/api/self-hosted/project-settings'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'
import {
  changeAccessKey,
  checkS3,
  clearLocalCopy,
  forgetNext,
  getStorageLocation,
  startMove,
  stopMove,
} from '@/lib/api/self-hosted/storage-place'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method === 'GET') return res.status(200).json(await getStorageLocation())
    if (req.method !== 'POST') return methodNotAllowed(res, req.method, ['GET', 'POST'])
    await run(req.body ?? {})
    return res.status(200).json(await getStorageLocation())
  } catch (error) {
    return sendSettingsError(res, error)
  }
}

async function run(body: Record<string, unknown>) {
  switch (body.action) {
    case 'check':
      return checkS3(body)
    case 'move-to-s3':
      return startMove('s3')
    case 'move-here':
      return startMove('here')
    case 'stop':
      return stopMove()
    case 'forget':
      return forgetNext()
    case 'change-key':
      return changeAccessKey(body)
    case 'remove-local-copy':
      return clearLocalCopy()
    default:
      throw new SettingsError('Unknown action')
  }
}
