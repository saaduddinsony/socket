import { NextApiRequest, NextApiResponse } from 'next'

import {
  createDashboardSession,
  DASHBOARD_SESSION_COOKIE,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
  isDashboardAuthEnabled,
  isValidDashboardLogin,
} from '@/lib/api/self-hosted/dashboard-auth'
import { IS_PLATFORM } from '@/lib/constants'

const MAX_FAILED_ATTEMPTS = 10
const LOCK_WINDOW_MS = 15 * 60 * 1000

// Failed attempts per address. Kept in memory: it only has to slow down password guessing.
const failedAttempts = new Map<string, { count: number; firstAt: number }>()

function clientAddress(req: NextApiRequest): string {
  const forwarded = req.headers['x-forwarded-for']
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim()
  return first || req.socket?.remoteAddress || 'unknown'
}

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

  const address = clientAddress(req)
  const now = Date.now()
  const attempts = failedAttempts.get(address)
  if (attempts && now - attempts.firstAt > LOCK_WINDOW_MS) failedAttempts.delete(address)

  if ((failedAttempts.get(address)?.count ?? 0) >= MAX_FAILED_ATTEMPTS) {
    return res
      .status(429)
      .json({ error: { message: 'Too many failed attempts. Try again in 15 minutes.' } })
  }

  const { username, password } = req.body || {}
  if (!isValidDashboardLogin(username, password)) {
    const current = failedAttempts.get(address) ?? { count: 0, firstAt: now }
    failedAttempts.set(address, { ...current, count: current.count + 1 })
    if (failedAttempts.size > 10_000) failedAttempts.clear()
    return res.status(401).json({ error: { message: 'Wrong username or password' } })
  }

  failedAttempts.delete(address)
  res.setHeader(
    'Set-Cookie',
    sessionCookie(req, createDashboardSession() as string, DASHBOARD_SESSION_MAX_AGE_SECONDS)
  )
  return res.status(200).json({ success: true })
}
