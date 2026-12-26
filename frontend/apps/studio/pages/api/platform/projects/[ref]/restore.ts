import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { setSocketProjectRunning } from '@/lib/api/self-hosted/metadata'
import { ProvisionerError } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const ref = req.query.ref as string
  if (ref === 'default') {
    return res.status(400).json({
      error: {
        message: 'The default project is this server itself and runs as long as Socket does',
      },
    })
  }

  try {
    await setSocketProjectRunning(ref, true)
    return res.status(200).json({ ref, status: 'ACTIVE_HEALTHY' })
  } catch (error: any) {
    const status = error instanceof ProvisionerError ? error.status : 400
    return res.status(status).json({ message: error.message, error: { message: error.message } })
  }
}
