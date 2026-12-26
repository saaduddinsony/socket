import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { AuthConfigError, getAuthConfig, updateAuthConfig } from '@/lib/api/self-hosted/auth-config'
import { DEFAULT_PROJECT } from '@/lib/constants/api'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return res.status(200).json(getAuthConfig())
    case 'PATCH':
      return handlePatch(req, res)
    default:
      res.setHeader('Allow', ['GET', 'PATCH'])
      return res.status(405).json({
        data: null,
        error: { message: `Method ${method} Not Allowed` },
      })
  }
}

async function handlePatch(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.query.ref !== DEFAULT_PROJECT.ref) {
      throw new AuthConfigError(
        'All projects on this server share one Auth service. Change its settings in the default project.'
      )
    }
    return res.status(200).json(updateAuthConfig(req.body ?? {}))
  } catch (error) {
    if (!(error instanceof AuthConfigError)) throw error
    return res.status(400).json({ error: { message: error.message } })
  }
}
