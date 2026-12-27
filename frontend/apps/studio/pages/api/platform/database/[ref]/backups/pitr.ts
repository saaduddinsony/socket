import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { disablePitr, enablePitr } from '@/lib/api/self-hosted/backups'
import { confirms, sendBackupError } from '@/lib/api/self-hosted/backups-http'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * Going back to any minute.
 * PUT     starts saving every change of this project (the database restarts once)
 * DELETE  stops that and removes what was saved
 * The state is part of GET .../backups, and a restore to a moment is POST .../backups/restore.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = String(req.query.ref)
  const body = (req.body ?? {}) as { confirm?: string }

  try {
    switch (req.method) {
      case 'PUT':
        await enablePitr()
        return res.status(202).json({ started: true })

      case 'DELETE':
        // What was saved cannot be brought back, so it is asked for by the project's ID
        if (!(await confirms(body.confirm, ref))) {
          return res.status(400).json({
            error: { message: 'Confirm with the ID of the project' },
          })
        }
        await disablePitr()
        return res.status(200).json({ enabled: false })

      default:
        res.setHeader('Allow', ['PUT', 'DELETE'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    return sendBackupError(res, error)
  }
}
