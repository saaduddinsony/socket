import type { NextApiRequest, NextApiResponse } from 'next'

import { notOffered, openToBrowsers, signInOrigin } from '@/lib/api/self-hosted/oauth/http'
import { authorizationServerMetadata } from '@/lib/api/self-hosted/oauth/urls'

/** Served as /.well-known/oauth-authorization-server: how an app signs in at this server. */
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  openToBrowsers(res)
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' })

  const origin = signInOrigin(req)
  if (!origin) return notOffered(res)

  res.setHeader('Cache-Control', 'public, max-age=300')
  return res.status(200).json(authorizationServerMetadata(origin))
}
