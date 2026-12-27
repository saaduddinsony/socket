import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { SettingsError } from '@/lib/api/self-hosted/project-settings'
import { currentStack } from '@/lib/api/self-hosted/project-stack'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'
import {
  getSigningView,
  SIGNING_ACTIONS,
  type SigningAction,
  startSigningStep,
} from '@/lib/api/self-hosted/signing'
import { audit, callerFromRequest } from '@/lib/api/self-hosted/team/request'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const isAction = (value: unknown): value is SigningAction =>
  SIGNING_ACTIONS.some((action) => action === value)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json(await getSigningView())
      case 'POST': {
        const action = req.body?.action
        if (!isAction(action)) throw new SettingsError(`Name one of: ${SIGNING_ACTIONS.join(', ')}`)
        const view = await startSigningStep(action)
        audit(req, await callerFromRequest(req), {
          action: `signing_keys.${action}`,
          projectRef: currentStack().ref,
        })
        return res.status(200).json(view)
      }
      default:
        return methodNotAllowed(res, req.method, ['GET', 'POST'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}
