// Shared by the API key routes (pages/api/v1/projects/[ref]/api-keys/).

import type { NextApiRequest } from 'next'

import { syncGatewayKeys } from './metadata'
import { SettingsError } from './project-settings'
import { currentStack } from './project-stack'

/** The project of a key request. A project without a stack of its own has no keys of its own. */
export function keyProjectRef(req: NextApiRequest): string {
  const { ref } = req.query
  const projectRef = typeof ref === 'string' ? ref : ref?.[0]
  if (!projectRef) throw new SettingsError('The request names no project.')
  if (projectRef !== 'default' && currentStack().kind !== 'stack') {
    throw new SettingsError(
      'This project shares the API and the keys of the default project. Manage the keys there.'
    )
  }
  return projectRef
}

/**
 * Tells the gateway about a change now. The change itself is already saved, so a failure
 * here says so: the gateway is told again by the scheduler until it has the change.
 */
export async function tellGateway(what: string): Promise<void> {
  try {
    await syncGatewayKeys()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new SettingsError(
      `${what}, but the gateway could not be told yet (${reason}). Socket keeps trying, so the change takes effect as soon as the gateway answers.`,
      503
    )
  }
}
