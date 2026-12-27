import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getAuthVersion } from '@/lib/api/self-hosted/auth-version'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res
      .status(405)
      .json({ message: `Method ${req.method} Not Allowed`, error: { message: 'Not allowed' } })
  }
  return res.status(200).json(await getAuthVersion())
}
