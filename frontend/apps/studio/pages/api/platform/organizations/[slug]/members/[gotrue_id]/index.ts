import { NextApiRequest, NextApiResponse } from 'next'

import { toMember } from '../index'
import apiWrapper from '@/lib/api/apiWrapper'
import {
  changeMemberRole,
  createPasswordResetLink,
  removeMember,
  resetMemberTwoStep,
} from '@/lib/api/self-hosted/team/accounts'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { roleName } from '@/lib/api/self-hosted/team/roles'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
import { emitPlatformEvent } from '@/lib/api/self-hosted/platform-webhooks/deliver'
import { memberData } from '@/lib/api/self-hosted/platform-webhooks/events'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 *   PATCH  { role_id }                          changes the member's role
 *   DELETE                                      removes the member
 *   POST   { action: 'reset_two_step' }         turns off their second step (lost phone)
 *   POST   { action: 'password_link' }          a link that lets them set a new password
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const slug = String(req.query.slug)
  const memberId = String(req.query.gotrue_id)

  try {
    const caller = await requireCaller(req)

    if (req.method === 'DELETE') {
      const member = await removeMember(caller, slug, memberId)
      audit(req, caller, {
        action: member.gotrue_id === caller.id ? 'member.leave' : 'member.remove',
        detail: { member: member.primary_email, role: roleName(member.role_id) },
      })
      // Tell subscribed endpoints someone left or was removed. emitPlatformEvent never throws,
      // so a webhook cannot undo the removal that already happened.
      await emitPlatformEvent({
        type: 'organization.member_removed',
        organizationIds: [member.organization_id],
        data: memberData({
          organization_id: member.organization_id,
          email: member.primary_email,
          role_id: member.role_id,
        }),
      })
      return res.status(200).json({ success: true })
    }

    if (req.method === 'PATCH') {
      const role = Number(req.body?.role_id)
      const member = await changeMemberRole(caller, slug, memberId, role)
      audit(req, caller, {
        action: 'member.role',
        detail: { member: member.primary_email, role: roleName(role) },
      })
      return res.status(200).json(toMember(member))
    }

    if (req.method === 'POST') {
      const action = req.body?.action
      if (action === 'reset_two_step') {
        const member = await resetMemberTwoStep(caller, slug, memberId)
        audit(req, caller, {
          action: 'member.reset_two_step',
          detail: { member: member.primary_email },
        })
        return res.status(200).json({ success: true })
      }
      if (action === 'password_link') {
        const link = await createPasswordResetLink(caller, slug, memberId)
        audit(req, caller, {
          action: 'member.password_link',
          detail: { member: link.invited_email },
        })
        return res
          .status(201)
          .json({
            token: link.token,
            expires_at: link.expires_at,
            invited_email: link.invited_email,
          })
      }
      throw new TeamError(400, 'Unknown action')
    }

    res.setHeader('Allow', ['PATCH', 'POST', 'DELETE'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    return sendError(res, error, req)
  }
}
