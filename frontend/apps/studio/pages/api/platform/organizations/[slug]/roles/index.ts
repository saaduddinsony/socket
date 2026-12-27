import type { NextApiRequest, NextApiResponse } from 'next'
import apiWrapper from '@/lib/api/apiWrapper'
import { ROLE_DESCRIPTIONS, ROLE_NAMES } from '@/lib/api/self-hosted/team/roles'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  // A member has one role for the whole organization. Roles for single projects are not built.
  return res.status(200).json({
    org_scoped_roles: ([1, 2, 3, 4] as const).map((id) => ({
      id,
      name: ROLE_NAMES[id],
      description: ROLE_DESCRIPTIONS[id],
      projects: [],
    })),
    project_scoped_roles: [],
  })
}
