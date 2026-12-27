// Shared by the routes of the Stripe and Vercel integrations.

import type { NextApiRequest } from 'next'

import { SettingsError } from '../project-settings'
import { currentStack } from '../project-stack'

/** The project a request is about. One without a stack of its own shares the default's database. */
export function integrationProjectRef(req: NextApiRequest): string {
  const ref = typeof req.query.ref === 'string' ? req.query.ref : undefined
  if (!ref) throw new SettingsError('The request names no project.')
  if (ref !== 'default' && currentStack().kind !== 'stack') {
    throw new SettingsError(
      'This project shares the database and the API of the default project. Connect it there.'
    )
  }
  return ref
}
