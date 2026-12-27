import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { legacyKeysEnabled, setLegacyKeysEnabled } from '@/lib/api/self-hosted/api-keys'
import { keyProjectRef, tellGateway } from '@/lib/api/self-hosted/api-keys-routes'
import { SettingsError } from '@/lib/api/self-hosted/project-settings'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** Whether the project's first two keys (anon and service_role) are still accepted. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET': {
        const { ref } = req.query
        const projectRef = typeof ref === 'string' ? ref : (ref?.[0] ?? 'default')
        return res.status(200).json({ enabled: await legacyKeysEnabled(projectRef) })
      }
      case 'PUT': {
        const projectRef = keyProjectRef(req)
        const wanted = req.query.enabled ?? req.body?.enabled
        if (wanted !== 'true' && wanted !== 'false' && typeof wanted !== 'boolean') {
          throw new SettingsError('Say enabled=true or enabled=false.')
        }
        const enabled = await setLegacyKeysEnabled(projectRef, wanted === true || wanted === 'true')
        await tellGateway(
          enabled ? 'The first keys were turned on' : 'The first keys were turned off'
        )
        return res.status(200).json({ enabled })
      }
      default:
        return methodNotAllowed(res, req.method, ['GET', 'PUT'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
