// What the API routes of "Sign in with Socket" share.

import type { NextApiRequest, NextApiResponse } from 'next'

import { IS_PLATFORM } from '@/lib/constants'
import { callerAddresses } from '../login-guard'
import { approverOf } from './approver'
import { isSecureOrigin, publicOrigin } from './urls'

/**
 * The public address of this server when signing in is possible here, otherwise null. It
 * needs a dashboard login (that is who approves) and HTTPS (tokens travel over it).
 */
export function signInOrigin(req: Pick<NextApiRequest, 'headers'>): string | null {
  if (IS_PLATFORM || !approverOf()) return null
  const origin = publicOrigin(req.headers)
  return isSecureOrigin(origin) ? origin : null
}

/**
 * Apps that run in a browser read these answers from another site. That is safe here: none
 * of these addresses looks at cookies, and what they give out is either public or needs a
 * secret the caller must already hold.
 */
export function openToBrowsers(res: NextApiResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version')
  res.setHeader('Access-Control-Max-Age', '3600')
}

export function neverStored(res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Pragma', 'no-cache')
}

/**
 * Who is calling, for counting registrations. Both the address the caller claims and the one
 * the gateway saw: behind a second proxy every caller shares the address the gateway saw, and
 * counting by that alone would let one stranger use up the allowance of everybody.
 */
export const callerKey = (req: NextApiRequest) => {
  const { claimed, peer } = callerAddresses(
    req.headers['x-forwarded-for'],
    req.socket?.remoteAddress
  )
  return `${claimed.slice(0, 64)}|${peer.slice(0, 64)}`
}

export const notOffered = (res: NextApiResponse) =>
  res.status(404).json({ error: 'not_found', error_description: 'Sign-in is not offered here' })
