import { NextApiRequest, NextApiResponse } from 'next'

import { toMember } from '../index'
import apiWrapper from '@/lib/api/apiWrapper'
import {
  changeMemberRole,
  createPasswordResetLink,
  removeMember,
  resetMemberTwoStep,
} from '@/lib/api/self-hosted/team/accounts'
import {
  projectRefsOfOrganization,
  reviewAsAdministrator,
  reviewDepartingAccess,
  DepartingScope,
} from '@/lib/api/self-hosted/team/departing-access'
import { getDirectory, roleIn } from '@/lib/api/self-hosted/team/directory'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { atLeast, ROLE, roleName, SERVER_ORGANIZATION_ID } from '@/lib/api/self-hosted/team/roles'
import { Caller } from '@/lib/api/self-hosted/team/directory'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
import { emitPlatformEvent } from '@/lib/api/self-hosted/platform-webhooks/deliver'
import { memberData } from '@/lib/api/self-hosted/platform-webhooks/events'

/**
 * A departing person's review, scoped to the organization they are leaving: only what reaches its
 * projects, unless the caller runs the whole server. Tailored to the caller: an administrator sees
 * every list, anyone else (a member leaving on their own) only what they made. The removal itself
 * has already gone through, so null here means the list could not be read, not that it was held up.
 */
async function departingReviewFor(caller: Caller, slug: string, memberId: string) {
  try {
    const directory = await getDirectory()
    const organizationId = directory.organizationBySlug.get(slug)
    if (organizationId === undefined) return null
    // Someone leaving on their own is no administrator from that moment, even if they were one; the
    // caller was read before the removal, so read them as a plain member for their own review.
    const forAdministrator = reviewAsAdministrator(
      caller.id,
      memberId,
      atLeast(roleIn(caller, organizationId), ROLE.ADMINISTRATOR)
    )
    const scope: DepartingScope = atLeast(roleIn(caller, SERVER_ORGANIZATION_ID), ROLE.ADMINISTRATOR)
      ? { all: true }
      : { projectRefs: await projectRefsOfOrganization(organizationId) }
    return await reviewDepartingAccess(memberId, scope, { forAdministrator })
  } catch {
    return null
  }
}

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
      // Their access tokens and connected apps keep working, so a remaining owner can look over
      // what they made and revoke it.
      const departingAccess = await departingReviewFor(caller, slug, member.gotrue_id)
      return res.status(200).json({ success: true, departingAccess })
    }

    if (req.method === 'PATCH') {
      const role = Number(req.body?.role_id)
      const member = await changeMemberRole(caller, slug, memberId, role)
      audit(req, caller, {
        action: 'member.role',
        detail: { member: member.primary_email, role: roleName(role) },
      })
      // A role below administrator can no longer manage keys or members, so the tokens and apps
      // they made while they could are worth a look. A move to owner or administrator keeps those
      // powers, so there is nothing to review.
      const departingAccess = atLeast(role, ROLE.ADMINISTRATOR)
        ? undefined
        : await departingReviewFor(caller, slug, member.gotrue_id)
      return res.status(200).json({ ...toMember(member), departingAccess })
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
