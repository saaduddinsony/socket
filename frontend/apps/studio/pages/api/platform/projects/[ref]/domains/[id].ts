import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  checkCustomDomain,
  CustomDomainInputError,
  removeCustomDomain,
} from '@/lib/api/self-hosted/custom-domains'
import { syncGatewayNow } from '@/lib/api/self-hosted/metadata'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const fail = (res: NextApiResponse, status: number, message: string) =>
  res.status(status).json({ message, error: { message } })

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  const id = String(req.query.id ?? '')
  if (!/^\d{1,18}$/.test(id)) return fail(res, 404, 'This domain is not in the list')
  try {
    // POST looks at the domain again. { force: true } serves it although its DNS does not
    // show this server's address, as happens behind a proxy such as Cloudflare's.
    if (req.method === 'POST') {
      const force = typeof req.body?.force === 'boolean' ? req.body.force : undefined
      const domain = await checkCustomDomain(ref, id, { force })
      if (!domain) return fail(res, 404, 'This domain is not in the list')
      await syncGatewayNow().catch(() => {})
      return res.status(200).json(domain)
    }
    if (req.method === 'DELETE') {
      if (!(await removeCustomDomain(ref, id))) return fail(res, 404, 'This domain is not in the list')
      await syncGatewayNow().catch(() => {})
      return res.status(200).json({ removed: true })
    }
    res.setHeader('Allow', ['POST', 'DELETE'])
    return fail(res, 405, `Method ${req.method} Not Allowed`)
  } catch (error) {
    if (error instanceof CustomDomainInputError) return fail(res, 400, error.message)
    return fail(res, 500, (error as Error).message || 'The domain could not be checked')
  }
}
