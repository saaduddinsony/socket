import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  BackupUnavailableError,
  createBackup,
  getBackupStatus,
} from '@/lib/api/self-hosted/backups'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGet(res)
    case 'POST':
      return handlePost(res)
    default:
      res.setHeader('Allow', ['GET', 'POST'])
      return res.status(405).json({ error: { message: `Method ${method} Not Allowed` } })
  }
}

async function handleGet(res: NextApiResponse) {
  // Backups are of the default database. A project with its own stack has none yet,
  // and must not be shown another project's.
  if (currentStack().kind !== 'default') {
    return res.status(200).json({
      region: process.env.DEFAULT_REGION || 'local',
      walg_enabled: false,
      pitr_enabled: false,
      backups: [],
      physical_backup_data: {},
    })
  }

  const status = await getBackupStatus()

  return res.status(200).json({
    region: process.env.DEFAULT_REGION || 'local',
    walg_enabled: false,
    pitr_enabled: false,
    backups: status.backups.map((backup, index) => ({
      id: index + 1,
      inserted_at: backup.createdAt,
      isPhysicalBackup: false,
      project_id: 1,
      status: 'COMPLETED',
    })),
    physical_backup_data: {},
    // Not part of the Supabase response: what the self-hosted Backups page shows
    socket: status,
  })
}

/** Starts a backup and answers at once: a large database outlasts any proxy timeout. */
async function handlePost(res: NextApiResponse) {
  if (currentStack().kind !== 'default') {
    return res.status(409).json({
      error: { message: 'Backups cover the default project only for now.' },
    })
  }

  const { enabled, running } = await getBackupStatus()
  if (!enabled || running) {
    return res.status(409).json({
      error: {
        message: running
          ? 'A backup is already running.'
          : 'Backups need the backups volume from the current docker-compose.yml.',
      },
    })
  }

  createBackup('manual').catch((error) => {
    // Kept in the backups folder too, where the Backups page reads it
    if (!(error instanceof BackupUnavailableError)) console.error('Manual backup failed:', error)
  })
  return res.status(202).json({ started: true })
}
