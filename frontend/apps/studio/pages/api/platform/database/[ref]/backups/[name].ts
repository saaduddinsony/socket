import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { deleteBackup, getBackupPath } from '@/lib/api/self-hosted/backups'
import { sendBackupError } from '@/lib/api/self-hosted/backups-http'

export const config = { api: { responseLimit: false } }

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const name = String(req.query.name)

  if (req.method === 'DELETE') {
    try {
      await deleteBackup(name)
      return res.status(200).json({ removed: true })
    } catch (error) {
      return sendBackupError(res, error)
    }
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET', 'DELETE'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const backupPath = await getBackupPath(name)
  if (!backupPath) return res.status(404).json({ error: { message: 'Backup not found' } })

  const { size } = await stat(backupPath)
  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('Content-Length', size)
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`)
  // A download that the browser cancels is not a server error
  await pipeline(createReadStream(backupPath), res as unknown as Writable).catch(() =>
    res.destroy()
  )
}
