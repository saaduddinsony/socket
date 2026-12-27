import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  createInvitation,
  type Invitation,
  listInvitations,
} from '@/lib/api/self-hosted/team/accounts'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { roleIn } from '@/lib/api/self-hosted/team/directory'
import { type Role, roleName } from '@/lib/api/self-hosted/team/roles'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const toInvitation = (invitation: Invitation, role: Role | null) => ({
  id: invitation.id,
  invited_at: invitation.invited_at,
  expires_at: invitation.expires_at,
  invited_email: invitation.invited_email,
  role_id: invitation.role_id,
  role_scoped_projects: [],
  resets_password: invitation.resets_password,
  // The link is the invitation: Socket sends no email, whoever invites passes it on
  // ...and it is shown only to someone who could have made it: an administrator must not be
  // able to pick up the link of a future owner, or an owner's new-password link
  token: role !== null && role <= invitation.role_id ? invitation.token : null,
})

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const slug = String(req.query.slug)

  try {
    if (req.method === 'GET') {
      const caller = await requireCaller(req)
      const invitations = await listInvitations(slug)
      return res
        .status(200)
        .json({
          invitations: invitations.map((invitation) => toInvitation(invitation, roleIn(caller, invitation.organization_id))),
        })
    }

    if (req.method === 'POST') {
      const caller = await requireCaller(req)
      const { email, role_id } = req.body || {}
      const invitation = await createInvitation(caller, slug, email, Number(role_id) || 3)
      audit(req, caller, {
        action: 'member.invite',
        detail: { member: invitation.invited_email, role: roleName(invitation.role_id) },
      })
      return res.status(201).json(toInvitation(invitation, roleIn(caller, invitation.organization_id)))
    }

    res.setHeader('Allow', ['GET', 'POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    return sendError(res, error, req)
  }
}
