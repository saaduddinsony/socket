import { NextApiRequest, NextApiResponse } from 'next'

import {
  createDashboardSession,
  DASHBOARD_SESSION_COOKIE,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
  isDashboardAuthEnabled,
  isValidDashboardLogin,
} from '@/lib/api/self-hosted/dashboard-auth'
import { callerAddresses, guardedLogin, LOCKED_MESSAGE } from '@/lib/api/self-hosted/login-guard'
import { IS_PLATFORM } from '@/lib/constants'

export function isSecureRequest(req: NextApiRequest): boolean {
  const proto = req.headers['x-forwarded-proto']
  return (Array.isArray(proto) ? proto[0] : proto)?.split(',')[0]?.trim() === 'https'
}

export function sessionCookie(req: NextApiRequest, value: string, maxAge: number): string {
  return [
    `${DASHBOARD_SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    ...(isSecureRequest(req) ? ['Secure'] : []),
  ].join('; ')
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })

  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  if (!isDashboardAuthEnabled()) {
    return res.status(503).json({
      error: {
        message: 'Set DASHBOARD_USERNAME and DASHBOARD_PASSWORD on the Studio service to sign in',
      },
    })
  }

  const { username, password } = req.body || {}
  const check = guardedLogin(
    callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress),
    () => isValidDashboardLogin(username, password)
  )
  if (check === 'locked') return res.status(429).json({ error: { message: LOCKED_MESSAGE } })
  if (check === 'wrong') {
    return res.status(401).json({ error: { message: 'Wrong username or password' } })
  }

  res.setHeader(
    'Set-Cookie',
    sessionCookie(req, createDashboardSession() as string, DASHBOARD_SESSION_MAX_AGE_SECONDS)
  )
  return res.status(200).json({ success: true })
}
