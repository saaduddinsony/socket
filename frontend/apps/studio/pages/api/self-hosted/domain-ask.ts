import { NextApiRequest, NextApiResponse } from 'next'

import { isServedDomain } from '@/lib/api/self-hosted/custom-domains'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * Socket's own edge asks this before it gets a certificate for a name (provisioner/edge.mjs).
 * 200 only for a custom domain of a project that was seen pointing at this server, so
 * nobody can make the server ask for certificates for names it has nothing to do with.
 * It tells a caller nothing but that, which the domain itself shows to anyone.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  const served = await isServedDomain(req.query.domain).catch(() => false)
  return res.status(served ? 200 : 404).json({ served })
}
