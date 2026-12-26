import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { currentStack } from '@/lib/api/self-hosted/project-stack'
import { getBackupPath } from '@/lib/api/self-hosted/backups'

export const config = { api: { responseLimit: false } }

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // Backups are of the default database only
  if (currentStack().kind !== 'default') {
    return res.status(404).json({ error: { message: 'Backup not found' } })
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const name = String(req.query.name)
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
