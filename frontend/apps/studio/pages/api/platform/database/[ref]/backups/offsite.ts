import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  disableOffsite,
  getOffsiteStatus,
  refreshOffsiteBackups,
  revealBackupKey,
  saveOffsite,
} from '@/lib/api/self-hosted/backups'
import { sendBackupError } from '@/lib/api/self-hosted/backups-http'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * The storage outside this server that every project's backups are copied to.
 *
 * GET     the settings, without the secret. `?reveal=key` adds the backup key
 * PUT     saves the settings, after a test file went there and came back
 * POST    reads again which backups the storage holds for this project
 * DELETE  stops copying. Nothing in the storage is removed
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET': {
        const status = await getOffsiteStatus()
        if (req.query.reveal !== 'key') return res.status(200).json(status)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ ...status, backupKey: await revealBackupKey() })
      }
      case 'PUT': {
        const { newKey } = await saveOffsite(req.body ?? {})
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ ...(await getOffsiteStatus()), newKey })
      }
      case 'POST':
        await refreshOffsiteBackups()
        return res.status(200).json({ refreshed: true })
      case 'DELETE':
        await disableOffsite()
        return res.status(200).json(await getOffsiteStatus())
      default:
        res.setHeader('Allow', ['GET', 'PUT', 'POST', 'DELETE'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    return sendBackupError(res, error)
  }
}
