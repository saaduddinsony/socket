import type { NextApiRequest, NextApiResponse } from 'next'

import {
  callerKey,
  neverStored,
  notOffered,
  openToBrowsers,
  signInOrigin,
} from '@/lib/api/self-hosted/oauth/http'
import { allowCall } from '@/lib/api/self-hosted/oauth/rate-limit'
import { revokeConnectionOfToken } from '@/lib/api/self-hosted/oauth/store'

/**
 * Lets an app end its own connection when it is removed (RFC 7009). Whoever holds one of a
 * connection's tokens may end it. The answer is the same whether the token existed or not.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  openToBrowsers(res)
  neverStored(res)
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS')
    return res.status(405).json({ error: 'invalid_request', error_description: 'Use POST' })
  }
  if (!signInOrigin(req)) return notOffered(res)
  if (!allowCall('token', callerKey(req))) {
    res.setHeader('Retry-After', '60')
    return res.status(429).json({ error: 'slow_down' })
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {}
  const token = Array.isArray(body.token) ? body.token[0] : body.token
  const clientId = Array.isArray(body.client_id) ? body.client_id[0] : body.client_id
  if (typeof token !== 'string' || typeof clientId !== 'string') {
    return res
      .status(400)
      .json({ error: 'invalid_request', error_description: 'token and client_id are required' })
  }
  try {
    await revokeConnectionOfToken(token, clientId)
  } catch (error) {
    console.error('Sign in with Socket: ending a connection failed:', error)
    return res.status(503).json({ error: 'server_error' })
  }
  return res.status(200).json({})
}
