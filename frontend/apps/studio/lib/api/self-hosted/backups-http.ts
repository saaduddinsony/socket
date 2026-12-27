import type { NextApiResponse } from 'next'

import { BackupUnavailableError } from './backups'
import { resolveProjectRef } from './metadata'
import { ProvisionerError } from './project-stack'
import { TeamError } from './team/team-error'

/**
 * Whether a request names the project it is about once more, as it must before data is
 * replaced or removed. People see and send the ID they can change, `ref` is the internal one.
 */
export async function confirms(confirm: unknown, ref: string): Promise<boolean> {
  if (typeof confirm !== 'string' || !confirm) return false
  return confirm === ref || (await resolveProjectRef(confirm)) === ref
}

/** Answers a failed backup request. Studio shows the top-level message, other clients read `error`. */
export function sendBackupError(res: NextApiResponse, error: unknown) {
  const message = error instanceof Error ? error.message : 'The request failed'
  const status =
    error instanceof ProvisionerError || error instanceof TeamError
      ? error.status
      : error instanceof BackupUnavailableError
        ? 409
        : 400
  return res.status(status).json({ message, error: { message } })
}
