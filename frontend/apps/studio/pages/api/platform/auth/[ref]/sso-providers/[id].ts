import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { deleteSsoProvider, SsoProviderError } from '@/lib/api/self-hosted/sso-providers'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'DELETE') {
    res.setHeader('Allow', ['DELETE'])
    return res
      .status(405)
      .json({ message: `Method ${req.method} Not Allowed`, error: { message: 'Not allowed' } })
  }
  try {
    await deleteSsoProvider(req.query.id)
    return res.status(200).json({ deleted: true })
  } catch (error) {
    if (!(error instanceof SsoProviderError)) throw error
    return res
      .status(error.status)
      .json({ message: error.message, error: { message: error.message } })
  }
}
