import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { deleteApiKey, getApiKeyRow, updateApiKey, viewOfRow } from '@/lib/api/self-hosted/api-keys'
import { keyProjectRef, tellGateway } from '@/lib/api/self-hosted/api-keys-routes'
import { SettingsError } from '@/lib/api/self-hosted/project-settings'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const projectRef = keyProjectRef(req)
    const id = typeof req.query.id === 'string' ? req.query.id : ''
    const reveal = req.query.reveal === 'true'

    switch (req.method) {
      case 'GET': {
        const row = await getApiKeyRow(projectRef, id)
        if (!row) throw new SettingsError('There is no such key in this project.', 404)
        return res.status(200).json(viewOfRow(row, reveal))
      }
      case 'PATCH':
        return res
          .status(200)
          .json(viewOfRow(await updateApiKey(projectRef, id, req.body ?? {}), false))
      case 'DELETE': {
        const row = await deleteApiKey(projectRef, id)
        await tellGateway('The key was deleted')
        return res.status(200).json(viewOfRow(row, false))
      }
      default:
        return methodNotAllowed(res, req.method, ['GET', 'PATCH', 'DELETE'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
