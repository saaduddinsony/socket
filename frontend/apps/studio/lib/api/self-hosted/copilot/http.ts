import type { NextApiRequest, NextApiResponse } from 'next'

import { currentStack } from '../project-stack'
import { requireCaller } from '../team/request'
import { TeamError } from '../team/team-error'
import { CopilotError } from './copilot-error'
import type { Owner } from './store'

/**
 * Who asks, in which project. The proxy checked the project of the address against the person's
 * role. Its ref is used and not the ID in the address, which people can change.
 */
export async function ownerOf(req: NextApiRequest): Promise<Owner> {
  const caller = await requireCaller(req)
  return { projectRef: currentStack().ref, member: caller.id }
}

export const one = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? ''

export function refuseMethod(req: NextApiRequest, res: NextApiResponse, allowed: string[]) {
  res.setHeader('Allow', allowed)
  const message = `Method ${req.method} Not Allowed`
  return res.status(405).json({ message, error: { message } })
}

/** What a person is told about a failure, and what the panel can do about it. */
export function failureOf(error: unknown): {
  status: number
  code: string
  message: string
} {
  if (error instanceof CopilotError) return error
  if (error instanceof TeamError) {
    return { status: error.status, code: 'refused', message: error.message }
  }
  console.error('Project Copilot:', error)
  return {
    status: 500,
    code: 'failed',
    message: 'Something went wrong on the server. Try again.',
  }
}

export function sendFailure(res: NextApiResponse, error: unknown) {
  const { status, code, message } = failureOf(error)
  return res.status(status).json({ code, message, error: { message } })
}
