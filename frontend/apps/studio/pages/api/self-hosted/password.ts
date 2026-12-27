import { NextApiRequest, NextApiResponse } from 'next'

import { startSession } from './sign-in'
import { changeOwnPassword } from '@/lib/api/self-hosted/team/accounts'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { IS_PLATFORM } from '@/lib/constants'

/** Changes the caller's own password. Every other session of theirs ends. */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const caller = await requireCaller(req)
    const { current_password, new_password } = req.body || {}
    await changeOwnPassword(caller.id, current_password, new_password)
    // The browser that changed it stays signed in, with a new session
    startSession(req, res, caller.id)
    audit(req, caller, { action: 'password.change' })
    return res.status(200).json({ success: true })
  } catch (error) {
    return sendError(res, error, req)
  }
}
