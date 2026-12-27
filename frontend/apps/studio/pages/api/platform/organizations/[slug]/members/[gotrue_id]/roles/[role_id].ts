import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { changeMemberRole, listMembers } from '@/lib/api/self-hosted/team/accounts'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { ROLE, roleName } from '@/lib/api/self-hosted/team/roles'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * The dashboard changes a role by giving the new one and taking the old one away. A member of
 * a Socket organization has exactly one role, so giving one replaces the other, and taking the
 * current one away leaves the weakest.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const slug = String(req.query.slug)
  const memberId = String(req.query.gotrue_id)
  const roleId = Number(req.query.role_id)

  try {
    const caller = await requireCaller(req)

    if (req.method === 'POST' || req.method === 'PUT') {
      const member = await changeMemberRole(caller, slug, memberId, roleId)
      audit(req, caller, {
        action: 'member.role',
        detail: { member: member.primary_email, role: roleName(roleId) },
      })
      return res.status(200).json({ success: true })
    }

    if (req.method === 'DELETE') {
      // Only when that still is their role: after a change it already went away
      const current = (await listMembers(slug)).find(
        (member) => member.gotrue_id === memberId || String(member.id) === memberId
      )
      if (current && current.role_id === roleId && roleId !== ROLE.READ_ONLY) {
        await changeMemberRole(caller, slug, memberId, ROLE.READ_ONLY)
        audit(req, caller, {
          action: 'member.role',
          detail: { member: current.primary_email, role: roleName(ROLE.READ_ONLY) },
        })
      }
      return res.status(200).json({ success: true })
    }

    res.setHeader('Allow', ['POST', 'PUT', 'DELETE'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    return sendError(res, error, req)
  }
}
