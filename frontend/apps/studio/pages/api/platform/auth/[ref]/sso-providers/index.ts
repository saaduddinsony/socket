import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  createSsoProvider,
  listSsoProviders,
  SsoProviderError,
} from '@/lib/api/self-hosted/sso-providers'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json(await listSsoProviders())
      case 'POST':
        return res.status(201).json(await createSsoProvider(req.body ?? {}))
      default:
        res.setHeader('Allow', ['GET', 'POST'])
        return res
          .status(405)
          .json({ message: `Method ${req.method} Not Allowed`, error: { message: 'Not allowed' } })
    }
  } catch (error) {
    if (!(error instanceof SsoProviderError)) throw error
    return res
      .status(error.status)
      .json({ message: error.message, error: { message: error.message } })
  }
}
