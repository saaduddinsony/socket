import type { NextApiResponse } from 'next'

import { BackupUnavailableError } from './backups'
import { ProvisionerError } from './project-stack'

/** Answers a failed backup request. Studio shows the top-level message, other clients read `error`. */
export function sendBackupError(res: NextApiResponse, error: unknown) {
  const message = error instanceof Error ? error.message : 'The request failed'
  const status =
    error instanceof ProvisionerError
      ? error.status
      : error instanceof BackupUnavailableError
        ? 409
        : 400
  return res.status(status).json({ message, error: { message } })
}
