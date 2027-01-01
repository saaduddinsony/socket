import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  type AccessTokenRow,
  createAccessToken,
  InvalidAccessTokenRequestError,
  levelOfPermissions,
  listAccessTokens,
} from '@/lib/api/self-hosted/access-tokens'
import { requireCaller } from '@/lib/api/self-hosted/team/request'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** A token as the dashboard lists it, with its access level in one word. */
const present = <T extends AccessTokenRow>(token: T) => ({
  ...token,
  access: levelOfPermissions(token.permissions),
})

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === 'GET') {
    try {
      const tokens = await listAccessTokens()
      return res.status(200).json(tokens.map(present))
    } catch (error: any) {
      console.error('Failed to list access tokens:', error)
      const message = error.message || 'Failed to list access tokens'
      return res.status(500).json({ message, error: { message } })
    }
  }

  if (req.method === 'POST') {
    try {
      // Record who is making the token, so a removed owner's tokens can be found later. The address
      // is kept as it is now, to show even after the person leaves.
      const caller = await requireCaller(req)
      // Read only unless the form asked for more
      const token = await createAccessToken(req.body ?? {}, { id: caller.id, email: caller.email })
      return res.status(201).json(present(token))
    } catch (error: any) {
      if (error instanceof InvalidAccessTokenRequestError) {
        return res.status(400).json({ message: error.message, error: { message: error.message } })
      }
      console.error('Failed to create access token:', error)
      const message = error.message || 'Failed to create access token'
      return res.status(500).json({ message, error: { message } })
    }
  }

  res.setHeader('Allow', ['GET', 'POST'])
  return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
}
