import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketOrganizations } from '@/lib/api/self-hosted/metadata'
import { roleIn } from '@/lib/api/self-hosted/team/directory'
import { requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { ROLE } from '@/lib/api/self-hosted/team/roles'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * What the caller may do, per organization, for the dashboard to show or hide controls. This
 * is a courtesy to the person: the proxy enforces the roles for every request, whatever the
 * dashboard shows.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const caller = await requireCaller(req)
    const organizations = await getSocketOrganizations()
    const permissions = organizations.flatMap((org) => {
      const role = roleIn(caller, org.id)
      if (role === null) return []
      return [
        {
          organization_id: org.id,
          organization_slug: org.slug,
          role_id: role,
          // Read-only members get the actions that only look, and never the secret keys
          actions:
            role === ROLE.READ_ONLY ? ['%:Read', '%:read', 'read:%', '%:Read:Select'] : ['%'],
          resources: ['%'],
          condition: null,
          project_refs: [],
          restrictive: false,
        },
      ]
    })
    return res.status(200).json(permissions)
  } catch (error) {
    return sendError(res, error)
  }
}
