import type { NextApiResponse } from 'next'

import { PgMetaDatabaseError } from './types'
import { SettingsError } from './project-settings'
import { ProvisionerError } from './project-stack'

/** Answers a failed settings request. Studio shows the top-level `message`. */
export function sendSettingsError(res: NextApiResponse, error: unknown) {
  const known =
    error instanceof SettingsError || error instanceof ProvisionerError
      ? error.status
      : error instanceof PgMetaDatabaseError
        ? 400
        : undefined
  const message =
    known !== undefined && error instanceof Error
      ? error.message
      : 'The setting could not be saved. The server log has the reason.'
  if (known === undefined) console.error('A settings request failed:', error)
  return res.status(known ?? 500).json({ message, error: { message } })
}

export function methodNotAllowed(
  res: NextApiResponse,
  method: string | undefined,
  allow: string[]
) {
  res.setHeader('Allow', allow)
  const message = `Method ${method} Not Allowed`
  return res.status(405).json({ message, data: null, error: { message } })
}
