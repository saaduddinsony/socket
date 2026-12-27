import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  deleteAccessToken,
  InvalidAccessTokenRequestError,
} from '@/lib/api/self-hosted/access-tokens'

import { dropLoginRolesEverywhere } from '@/lib/api/self-hosted/management/login-role'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { id } = req.query
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: { message: 'Token id is required' } })
  }

  if (req.method === 'DELETE') {
    try {
      const deleted = await deleteAccessToken(id)
      // Database logins the CLI was given with this token end with it
      if (deleted) await dropLoginRolesEverywhere(Number(id))
      return res.status(200).json({ success: true })
    } catch (error: any) {
      if (error instanceof InvalidAccessTokenRequestError) {
        return res.status(404).json({ message: error.message, error: { message: error.message } })
      }
      console.error('Failed to delete access token:', error)
      const message = error.message || 'Failed to delete access token'
      return res.status(500).json({ message, error: { message } })
    }
  }

  res.setHeader('Allow', ['DELETE'])
  return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
}
