import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const THIRD_PARTY_AUTH_UNAVAILABLE =
  'Third-party auth is not available on this server yet. Socket has no service that checks sign-in tokens of another provider.'

// The list is always empty and nothing can be added. An earlier version kept providers in
// the memory of the dashboard: they were lost at a restart and no service ever read them.
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return res.status(200).json([])

    case 'POST':
    case 'DELETE':
      return res.status(501).json({ data: null, error: { message: THIRD_PARTY_AUTH_UNAVAILABLE } })

    default:
      res.setHeader('Allow', ['GET', 'POST', 'DELETE'])
      return res.status(405).json({ data: null, error: { message: `Method ${method} Not Allowed` } })
  }
}
