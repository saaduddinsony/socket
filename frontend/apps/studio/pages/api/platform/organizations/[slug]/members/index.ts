import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { listMembers, type TeamMember } from '@/lib/api/self-hosted/team/accounts'
import { sendError } from '@/lib/api/self-hosted/team/request'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

export const toMember = (member: TeamMember) => ({
  id: member.id,
  is_owner: member.role_id === 1,
  primary_email: member.primary_email,
  username: member.username || member.primary_email.split('@')[0],
  role_ids: [member.role_id],
  project_scoped_roles: [],
  mfa_enabled: member.mfa_enabled,
  gotrue_id: member.gotrue_id || `user-${member.id}`,
  created_at: member.created_at,
  // Socket's own: whether this row has a login behind it, and whose it is
  has_login: member.has_login,
  is_server_login: member.is_server_login,
  last_sign_in_at: member.last_sign_in_at,
})

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    const members = await listMembers(String(req.query.slug))
    return res.status(200).json(members.map(toMember))
  } catch (error) {
    return sendError(res, error)
  }
}
