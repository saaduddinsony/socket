import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { AuthConfigError, updateAuthConfig } from '@/lib/api/self-hosted/auth-config'
import { DEFAULT_PROJECT } from '@/lib/constants/api'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** Saves Auth hooks. The same store as the other Auth settings, limited to the hook keys. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'PATCH') {
    res.setHeader('Allow', ['PATCH'])
    return res
      .status(405)
      .json({ message: `Method ${req.method} Not Allowed`, error: { message: 'Not allowed' } })
  }
  try {
    if (req.query.ref !== DEFAULT_PROJECT.ref && currentStack().kind === 'default') {
      throw new AuthConfigError(
        'This project shares the Auth service of the default project. Change its hooks in the default project.'
      )
    }
    const body: Record<string, unknown> = req.body ?? {}
    const other = Object.keys(body).filter((key) => !key.startsWith('HOOK_'))
    if (other.length > 0) {
      throw new AuthConfigError(`Not a hook setting: ${other.join(', ')}. Nothing was saved.`)
    }
    return res.status(200).json(updateAuthConfig(body))
  } catch (error) {
    if (!(error instanceof AuthConfigError)) throw error
    return res.status(400).json({ message: error.message, error: { message: error.message } })
  }
}
