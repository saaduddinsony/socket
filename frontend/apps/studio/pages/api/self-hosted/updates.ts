import { NextApiRequest, NextApiResponse } from 'next'

import { getUpdateStatus, startUpdate, UpdateError } from '@/lib/api/self-hosted/updates'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * GET: the running version, the newest release and the state of an update (`?refresh=true`
 * asks the release source again). POST `{ version, backup }`: install the newest release.
 * Signed-in dashboard users only: proxy.ts checks the session before this runs.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  // Asked every few seconds while an update runs, and the answer changes each time
  res.setHeader('Cache-Control', 'no-store')

  try {
    if (req.method === 'GET') {
      return res.status(200).json(await getUpdateStatus({ refresh: req.query.refresh === 'true' }))
    }
    if (req.method === 'POST') {
      const job = await startUpdate({
        version: req.body?.version,
        backup: req.body?.backup !== false,
      })
      return res.status(202).json({ job })
    }
    res.setHeader('Allow', ['GET', 'POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    const status = error instanceof UpdateError ? error.status : 500
    const message = error instanceof Error ? error.message : 'Something went wrong'
    return res.status(status).json({ message, error: { message } })
  }
}
