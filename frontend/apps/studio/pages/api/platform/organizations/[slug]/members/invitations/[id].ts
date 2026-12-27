import { NextApiRequest, NextApiResponse } from 'next'

import { startSession } from '@/pages/api/self-hosted/sign-in'
import apiWrapper from '@/lib/api/apiWrapper'
import { isDashboardAuthEnabled } from '@/lib/api/self-hosted/dashboard-auth'
import {
  callerAddresses,
  isLockedOut,
  LOCKED_MESSAGE,
  recordFailedLogin,
} from '@/lib/api/self-hosted/login-guard'
import {
  acceptInvitation,
  deleteInvitation,
  findInvitation,
  getAccountByLogin,
  isInvitationOpen,
  isInvitationToken,
  recordSignIn,
} from '@/lib/api/self-hosted/team/accounts'
import { recordAudit } from '@/lib/api/self-hosted/team/audit'
import {
  audit,
  callerFromRequest,
  requireCaller,
  sendError,
} from '@/lib/api/self-hosted/team/request'
import { roleName } from '@/lib/api/self-hosted/team/roles'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * With the number of an invitation: DELETE takes it back (members only, checked by the proxy).
 *
 * With the long code from an invitation link, this route is open to anyone, because the person
 * invited has no login yet. The code is the proof. GET describes the invitation, POST accepts it.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const slug = String(req.query.slug)
  const id = String(req.query.id)

  try {
    if (!isInvitationToken(id)) {
      if (req.method !== 'DELETE' || !/^\d+$/.test(id)) {
        res.setHeader('Allow', ['DELETE'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
      }
      const caller = await requireCaller(req)
      const removed = await deleteInvitation(caller, slug, Number(id))
      if (removed) {
        audit(req, caller, {
          action: 'member.invite_revoke',
          detail: { member: removed.invited_email },
        })
      }
      return res.status(200).json({ success: true })
    }

    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', ['GET', 'POST'])
      return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }

    // Guessing codes is counted like guessing passwords
    const addresses = callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress)
    if (isLockedOut(addresses)) throw new TeamError(429, LOCKED_MESSAGE)

    const invitation = await findInvitation(id)
    if (!invitation) {
      recordFailedLogin(addresses)
      return res.status(req.method === 'GET' ? 200 : 410).json({
        token_does_not_exist: true,
        error: { message: 'This link is not valid' },
      })
    }

    const caller = await callerFromRequest(req)
    const signedInAs = isDashboardAuthEnabled() ? (caller?.id ?? null) : null

    if (req.method === 'GET') {
      if (!isInvitationOpen(invitation)) return res.status(200).json({ expired_token: true })
      const account = await getAccountByLogin(invitation.invited_email)
      return res.status(200).json({
        token_does_not_exist: false,
        expired_token: false,
        email_match: true,
        organization_name: invitation.organization_name,
        organization_slug: invitation.organization_slug,
        role_name: roleName(invitation.role_id),
        invited_email: invitation.invited_email,
        resets_password: invitation.resets_password,
        // Whether to ask for a new password, or for a sign-in with the login they have
        has_login: !!account,
        signed_in_as_invited: !!account && signedInAs === account.id,
        signed_in_as: caller?.email || null,
      })
    }

    const accepted = await acceptInvitation(id, req.body || {}, signedInAs)
    if (accepted.created || invitation.resets_password) {
      startSession(req, res, accepted.accountId)
      await recordSignIn(accepted.accountId)
    }
    recordAudit({
      actorId: accepted.accountId,
      actorEmail: invitation.invited_email,
      actorRole: roleName(invitation.role_id),
      action: invitation.resets_password ? 'password.reset_by_link' : 'member.join',
      method: 'POST',
      path: `/api/platform/organizations/${slug}/members/invitations`,
      organizationId: invitation.organization_id,
      ip: addresses.claimed,
    })
    return res.status(200).json({ success: true, organization_slug: accepted.organizationSlug })
  } catch (error) {
    // The numbered form is a member taking a link back; the long form records itself
    return sendError(res, error, isInvitationToken(id) ? undefined : req)
  }
}
