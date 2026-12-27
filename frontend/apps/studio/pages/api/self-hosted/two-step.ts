import { NextApiRequest, NextApiResponse } from 'next'

import { isValidDashboardLogin } from '@/lib/api/self-hosted/dashboard-auth'
import {
  checkSecondStep,
  confirmTwoStep,
  getAccount,
  hasTwoStep,
  startTwoStep,
  turnOffTwoStep,
} from '@/lib/api/self-hosted/team/accounts'
import { verifyPassword } from '@/lib/api/self-hosted/team/passwords'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * Two-step sign-in for the caller's own login.
 *   GET                      whether it is on, and how many recovery codes are left
 *   POST { action: start }   a new secret to scan
 *   POST { action: confirm } turns it on with a code from the app, answers the recovery codes
 *   DELETE { code }          turns it off, with a code from the app or a recovery code
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })

  try {
    const caller = await requireCaller(req)
    const account = await getAccount(caller.id)
    if (!account) throw new TeamError(404, 'This login no longer exists')

    if (req.method === 'GET') {
      return res.status(200).json({
        enabled: hasTwoStep(account),
        enabled_at: account.totp_enabled_at,
        recovery_codes_left: account.recovery_codes.length,
      })
    }

    if (req.method === 'POST') {
      const { action, code, password } = req.body || {}
      if (action === 'start') {
        // Asking for the password again keeps a borrowed, unlocked browser from adding its own app
        const passwordIsRight = account.is_server_login
          ? isValidDashboardLogin(process.env.DASHBOARD_USERNAME, password)
          : await verifyPassword(password, account.password_hash)
        if (!passwordIsRight) throw new TeamError(403, 'The password is wrong')
        return res.status(200).json(await startTwoStep(caller.id))
      }
      if (action === 'confirm') {
        const recoveryCodes = await confirmTwoStep(caller.id, code)
        audit(req, caller, { action: 'two_step.on' })
        return res.status(200).json({ recovery_codes: recoveryCodes })
      }
      throw new TeamError(400, 'Unknown action')
    }

    if (req.method === 'DELETE') {
      if (!hasTwoStep(account)) return res.status(200).json({ success: true })
      if (!(await checkSecondStep(account, req.body?.code))) {
        throw new TeamError(403, 'That code is not right')
      }
      await turnOffTwoStep(caller.id)
      audit(req, caller, { action: 'two_step.off' })
      return res.status(200).json({ success: true })
    }

    res.setHeader('Allow', ['GET', 'POST', 'DELETE'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    return sendError(res, error, req)
  }
}
