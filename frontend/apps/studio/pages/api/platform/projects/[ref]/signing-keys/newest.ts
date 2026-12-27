import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { methodNotAllowed } from '@/lib/api/self-hosted/settings-response'
import { newestKeys } from '@/lib/api/self-hosted/signing'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** The keys to put into apps, readable. While a new secret is prepared these are its keys. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return methodNotAllowed(res, req.method, ['GET'])
  return res.status(200).json(newestKeys())
}
