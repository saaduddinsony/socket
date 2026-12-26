import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getEmailTemplate } from '@/lib/api/self-hosted/auth-config'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** GoTrue downloads the email texts that were edited in Studio from here. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const template = getEmailTemplate(String(req.query.name))
  if (template === null) return res.status(404).json({ error: { message: 'Template not found' } })

  // Not text/html: this is a source text, and nobody should open it as a page
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  return res.status(200).send(template)
}
