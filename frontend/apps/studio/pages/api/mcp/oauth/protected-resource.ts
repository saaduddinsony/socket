import type { NextApiRequest, NextApiResponse } from 'next'

import {
  neverStored,
  notOffered,
  openToBrowsers,
  signInOrigin,
} from '@/lib/api/self-hosted/oauth/http'
import { projectOfMcpPath, protectedResourceMetadata } from '@/lib/api/self-hosted/oauth/urls'

/**
 * Served as /.well-known/oauth-protected-resource[/mcp | /projects/<ref>/mcp]: tells an app
 * where to sign in for an MCP address. The same answer is given for a project that does not
 * exist, so this cannot be used to find out which projects a server has.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  openToBrowsers(res)
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' })

  const origin = signInOrigin(req)
  if (!origin) return notOffered(res)

  const path = ([] as string[]).concat(req.query.path ?? []).join('/')
  const ref = path === '' ? 'default' : projectOfMcpPath(`/${path}`)
  if (!ref) return notOffered(res)

  // Built from the address of the request, so a cache in front must never hand one caller's
  // answer to another
  neverStored(res)
  return res.status(200).json(protectedResourceMetadata(origin, ref))
}
