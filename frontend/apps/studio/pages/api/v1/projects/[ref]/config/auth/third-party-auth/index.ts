import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  createThirdPartyIssuer,
  listThirdPartyIssuers,
  ThirdPartyAuthError,
} from '@/lib/api/self-hosted/third-party-auth'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

// The providers whose sign-in tokens this project accepts on its data API
async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json(await listThirdPartyIssuers())
      case 'POST':
        return res.status(201).json(await createThirdPartyIssuer(req.body ?? {}))
      default:
        res.setHeader('Allow', ['GET', 'POST'])
        return res
          .status(405)
          .json({ message: `Method ${req.method} Not Allowed`, error: { message: 'Not allowed' } })
    }
  } catch (error) {
    if (!(error instanceof ThirdPartyAuthError)) throw error
    return res
      .status(error.status)
      .json({ message: error.message, error: { message: error.message } })
  }
}
