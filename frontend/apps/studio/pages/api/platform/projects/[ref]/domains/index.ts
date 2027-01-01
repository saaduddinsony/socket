import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  addCustomDomain,
  CustomDomainInputError,
  listCustomDomains,
} from '@/lib/api/self-hosted/custom-domains'
import { syncGatewayNow } from '@/lib/api/self-hosted/metadata'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const fail = (res: NextApiResponse, status: number, message: string) =>
  res.status(status).json({ message, error: { message } })

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  try {
    if (req.method === 'GET') return res.status(200).json(await listCustomDomains(ref))
    if (req.method === 'POST') {
      const domain = await addCustomDomain(ref, req.body?.domain)
      // The gateway answers the check for the new name from now on
      await syncGatewayNow().catch(() => {})
      return res.status(201).json(domain)
    }
    res.setHeader('Allow', ['GET', 'POST'])
    return fail(res, 405, `Method ${req.method} Not Allowed`)
  } catch (error) {
    if (error instanceof CustomDomainInputError) return fail(res, 400, error.message)
    return fail(res, 500, (error as Error).message || 'The custom domains could not be read')
  }
}
