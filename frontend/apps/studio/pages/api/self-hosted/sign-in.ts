import { NextApiRequest, NextApiResponse } from 'next'

import {
  createDashboardSession,
  createTwoStepTicket,
  DASHBOARD_SESSION_COOKIE,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
  isDashboardAuthEnabled,
  isValidDashboardLogin,
  readTwoStepTicket,
} from '@/lib/api/self-hosted/dashboard-auth'
import {
  callerAddresses,
  isLockedOut,
  LOCKED_MESSAGE,
  recordFailedLogin,
  recordGoodLogin,
} from '@/lib/api/self-hosted/login-guard'
import {
  type Account,
  checkSecondStep,
  DamagedServerLoginError,
  getAccount,
  getAccountByLogin,
  getServerLoginAccount,
  hasTwoStep,
  recordSignIn,
} from '@/lib/api/self-hosted/team/accounts'
import { recordAudit } from '@/lib/api/self-hosted/team/audit'
import { lastKnownServerLoginTwoStep } from '@/lib/api/self-hosted/team/directory'
import { applyLoginRequests } from '@/lib/api/self-hosted/team/login-requests'
import { verifyPassword } from '@/lib/api/self-hosted/team/passwords'
import { SERVER_LOGIN_ID } from '@/lib/api/self-hosted/team/roles'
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

/** Starts a session for this person and sets its cookie. */
export function startSession(req: NextApiRequest, res: NextApiResponse, userId: string) {
  res.setHeader(
    'Set-Cookie',
    sessionCookie(
      req,
      createDashboardSession(Date.now(), userId) as string,
      DASHBOARD_SESSION_MAX_AGE_SECONDS
    )
  )
}

/** The server's own login, as far as the server's settings alone describe it */
const SERVER_LOGIN_WITHOUT_DATABASE: Account = {
  id: SERVER_LOGIN_ID,
  email: '',
  username: null,
  first_name: '',
  last_name: '',
  password_hash: null,
  is_server_login: true,
  totp_secret: null,
  totp_pending_secret: null,
  totp_enabled_at: null,
  totp_last_step: null,
  recovery_codes: [],
  last_sign_in_at: null,
  created_at: '',
  sessions_valid_from_ms: 0,
}

const DATABASE_DOWN =
  'The database is not answering, so sign-ins cannot be checked. Try again shortly.'

/**
 * The account a username and password belong to, or null. The login from the server's settings
 * is checked against those settings, everyone else against their stored password.
 */
async function accountOfLogin(username: unknown, password: unknown): Promise<Account | null> {
  if (typeof username !== 'string' || typeof password !== 'string') return null

  if (isValidDashboardLogin(username, password)) {
    // Spend the time a stored password takes, so the two kinds of login cannot be told apart
    await verifyPassword(password, null)
    try {
      return (await getServerLoginAccount()) ?? SERVER_LOGIN_WITHOUT_DATABASE
    } catch (error) {
      if (error instanceof DamagedServerLoginError) throw error
      // The way back in must not depend on the database. Without it, the password is enough
      // only when this login is known to have no second step.
      if (lastKnownServerLoginTwoStep() === false) return SERVER_LOGIN_WITHOUT_DATABASE
      throw error
    }
  }
  const account = await getAccountByLogin(username)
  // The server's login has no stored password, so `verifyPassword` refuses it here
  const matches = await verifyPassword(password, account?.password_hash)
  return account && !account.is_server_login && matches ? account : null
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

  const addresses = callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress)
  if (isLockedOut(addresses)) {
    return res.status(429).json({ error: { message: LOCKED_MESSAGE } })
  }

  const { username, password, ticket, code } = req.body || {}

  // Wrong guesses are also counted per login name, whatever address they come from, so that
  // switching addresses is no way around the limit
  const guardOf = (name: string) => ({
    claimed: `login:${name.toLowerCase().slice(0, 100)}@${addresses.claimed}`,
    peer: `login:${name.toLowerCase().slice(0, 100)}`,
  })
  const failed = (name: string | null) => {
    recordFailedLogin(addresses)
    if (name) recordFailedLogin(guardOf(name))
  }
  const record = (action: string, account: Account | null, detail: Record<string, unknown> = {}) =>
    recordAudit({
      actorId: account?.id ?? null,
      actorEmail: account?.email ?? null,
      action,
      method: 'POST',
      path: '/api/self-hosted/sign-in',
      ip: addresses.claimed,
      detail,
    })

  try {
    // Somebody on the server may just have opened a locked login again
    await applyLoginRequests().catch((error) => console.error('A login reset failed:', error))

    // The second step: the ticket from the first step, and a code
    if (ticket !== undefined) {
      const userId = readTwoStepTicket(ticket)
      const account = userId ? await getAccount(userId) : null
      if (!account || !hasTwoStep(account)) {
        return res.status(401).json({
          error: { message: 'That took too long. Enter your password again.' },
          restart: true,
        })
      }
      // Ten wrong codes for one login, from anywhere, and the code step is shut for a while:
      // a code has only six digits
      const codeGuard = { claimed: `code:${account.id}`, peer: `code:${account.id}` }
      if (isLockedOut(codeGuard)) {
        return res.status(429).json({ error: { message: LOCKED_MESSAGE } })
      }
      const used = await checkSecondStep(account, code)
      if (!used) {
        recordFailedLogin(addresses)
        recordFailedLogin(codeGuard)
        record('sign_in.failed', account, { step: 'code' })
        return res.status(401).json({ error: { message: 'That code is not right' } })
      }
      recordGoodLogin(addresses)
      recordGoodLogin(codeGuard)
      startSession(req, res, account.id)
      await recordSignIn(account.id)
      record('sign_in', account, { second_step: used })
      return res.status(200).json({ success: true })
    }

    const loginName = typeof username === 'string' && username ? username : null
    if (loginName && isLockedOut(guardOf(loginName))) {
      return res.status(429).json({ error: { message: LOCKED_MESSAGE } })
    }
    const account = await accountOfLogin(username, password)
    if (!account) {
      failed(loginName)
      record('sign_in.failed', null, {
        login: typeof username === 'string' ? username.slice(0, 100) : null,
      })
      return res.status(401).json({ error: { message: 'Wrong username or password' } })
    }

    if (hasTwoStep(account)) {
      // The password was right, but nothing is open yet. Wrong codes are counted from here.
      return res.status(200).json({ two_step: true, ticket: createTwoStepTicket(account.id) })
    }

    recordGoodLogin(addresses)
    startSession(req, res, account.id)
    // The session stands, whether or not the time of it could be written down
    await recordSignIn(account.id).catch(() => {})
    record('sign_in', account)
    return res.status(200).json({ success: true })
  } catch (error) {
    if (error instanceof DamagedServerLoginError) {
      return res.status(403).json({ error: { message: error.message } })
    }
    console.error('Could not check a sign-in:', error)
    return res.status(503).json({ error: { message: DATABASE_DOWN } })
  }
}
