import type { NextApiRequest, NextApiResponse } from 'next'

import {
  InvalidClientError,
  newRegisteredClientId,
  normalizeRegistration,
} from '@/lib/api/self-hosted/oauth/clients'
import {
  callerKey,
  neverStored,
  notOffered,
  openToBrowsers,
  signInOrigin,
} from '@/lib/api/self-hosted/oauth/http'
import { allowRegistration } from '@/lib/api/self-hosted/oauth/rate-limit'
import { saveRegisteredClient } from '@/lib/api/self-hosted/oauth/store'

/**
 * Lets an app register itself (RFC 7591), for apps that do not name themselves by an address.
 * Registering gives an app nothing but an ID and the right to ask: a person still has to sign
 * in to the dashboard and approve it. It needs no login, so it is counted and capped.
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

  if (!allowRegistration(callerKey(req))) {
    res.setHeader('Retry-After', '3600')
    return res.status(429).json({
      error: 'slow_down',
      error_description: 'Too many apps registered from here. Try again later.',
    })
  }

  try {
    const { name, redirectUris } = normalizeRegistration(req.body)
    const id = newRegisteredClientId()
    if (!(await saveRegisteredClient({ id, name, redirectUris }))) {
      return res.status(503).json({
        error: 'temporarily_unavailable',
        error_description:
          'This server has as many registered apps in use as it keeps. Disconnect one first.',
      })
    }
    return res.status(201).json({
      client_id: id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
  } catch (error) {
    if (error instanceof InvalidClientError) {
      return res
        .status(400)
        .json({ error: 'invalid_client_metadata', error_description: error.message })
    }
    console.error('Sign in with Socket: registering an app failed:', error)
    return res.status(500).json({ error: 'server_error' })
  }
}
