import type { NextApiRequest, NextApiResponse } from 'next'

import {
  neverStored,
  notOffered,
  openToBrowsers,
  signInOrigin,
} from '@/lib/api/self-hosted/oauth/http'
import { exchangeToken, TokenError } from '@/lib/api/self-hosted/oauth/server'

/**
 * The token address. An app trades the one-time code from a sign-in, or a refresh token, for
 * a new pair of tokens. It needs no login: the code, the PKCE verifier and the refresh token
 * are the proof. Calls are not counted: the secrets are too long to guess, and a count could
 * be used by a stranger to lock real apps out.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  openToBrowsers(res)
  neverStored(res)
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS')
    return res.status(405).json({ error: 'invalid_request', error_description: 'Use POST' })
  }

  const origin = signInOrigin(req)
  if (!origin) return notOffered(res)

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {}
  try {
    return res.status(200).json(await exchangeToken(body, origin))
  } catch (error) {
    if (error instanceof TokenError) {
      return res.status(400).json({ error: error.code, error_description: error.message })
    }
    console.error('Sign in with Socket: the token address failed:', error)
    return res
      .status(500)
      .json({ error: 'server_error', error_description: 'Socket could not complete the sign-in' })
  }
}
