import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { deleteThirdPartyIssuer, ThirdPartyAuthError } from '@/lib/api/self-hosted/third-party-auth'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'DELETE') {
    res.setHeader('Allow', ['DELETE'])
    return res
      .status(405)
      .json({ message: `Method ${req.method} Not Allowed`, error: { message: 'Not allowed' } })
  }
  try {
    await deleteThirdPartyIssuer(req.query.tpa_id)
    return res.status(200).json({})
  } catch (error) {
    if (!(error instanceof ThirdPartyAuthError)) throw error
    return res
      .status(error.status)
      .json({ message: error.message, error: { message: error.message } })
  }
}
