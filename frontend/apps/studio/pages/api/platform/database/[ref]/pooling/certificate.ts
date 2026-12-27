import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getPoolerCertificate, PoolerError } from '@/lib/api/self-hosted/pooler'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** The certificate authority of this project's pooler, for clients that verify the server. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    const certificate = await getPoolerCertificate()
    res.setHeader('Content-Type', 'application/x-pem-file')
    res.setHeader('Content-Disposition', 'attachment; filename="socket-database-ca.crt"')
    return res.status(200).send(certificate)
  } catch (error) {
    if (error instanceof PoolerError) {
      return res
        .status(error.status)
        .json({ message: error.message, error: { message: error.message } })
    }
    throw error
  }
}
