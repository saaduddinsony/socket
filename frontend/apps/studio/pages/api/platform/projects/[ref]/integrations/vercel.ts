import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { integrationProjectRef } from '@/lib/api/self-hosted/integrations/project'
import {
  connectVercel,
  disconnectVercel,
  getVercelState,
  listVercelProjects,
  listVercelTeams,
  sendToVercel,
  VercelConflictError,
} from '@/lib/api/self-hosted/integrations/vercel'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

/**
 * The Vercel connection of a project.
 *
 * GET                       the state; `?list=projects&search=` the Vercel projects to choose from
 * POST { action: 'teams' }  the teams a token reaches, before it is saved
 * POST { action: 'connect' } save the token
 * POST { action: 'send' }   send the address and keys
 * DELETE                    forget the token; `?remove=true` also removes the variables at Vercel
 */
export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store')
  try {
    const ref = integrationProjectRef(req)
    const body = req.body ?? {}
    switch (req.method) {
      case 'GET':
        if (req.query.list === 'projects') {
          const search = typeof req.query.search === 'string' ? req.query.search : undefined
          return res.status(200).json(await listVercelProjects(ref, search))
        }
        break
      case 'POST':
        if (body.action === 'teams') return res.status(200).json(await listVercelTeams(body.token))
        if (body.action === 'connect') await connectVercel(ref, body)
        else if (body.action === 'send') await sendToVercel(ref, body)
        else return res.status(400).json({ message: 'action must be teams, connect or send' })
        break
      case 'DELETE':
        await disconnectVercel(ref, req.query.remove === 'true')
        break
      default:
        return methodNotAllowed(res, req.method, ['GET', 'POST', 'DELETE'])
    }
    return res.status(200).json(await getVercelState(ref))
  } catch (error) {
    if (error instanceof VercelConflictError) {
      const { message, variables } = error
      return res.status(409).json({ message, error: { message }, variables })
    }
    return sendSettingsError(res, error)
  }
}
