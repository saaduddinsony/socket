import { NextApiRequest, NextApiResponse } from 'next'

import { getDirectory } from '@/lib/api/self-hosted/team/directory'
import { requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { ROLE, roleName } from '@/lib/api/self-hosted/team/roles'
import { IS_PLATFORM } from '@/lib/constants'

/** Who is signed in, and their role in each organization. */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const caller = await requireCaller(req)
    const directory = await getDirectory().catch(() => null)
    const user = directory?.users.get(caller.id)

    const organizations = [...(directory?.organizationBySlug.entries() ?? [])]
      // The first organization answers to its own slug and to the ones it started with
      .map(([slug, id]) => {
        const role = caller.isServerLogin ? ROLE.OWNER : (caller.roles.get(id) ?? null)
        return role === null ? null : { id, slug, role_id: role, role_name: roleName(role) }
      })
      .filter(Boolean)

    return res.status(200).json({
      id: caller.id,
      email: caller.email,
      name: caller.name,
      username: user?.username ?? null,
      is_server_login: caller.isServerLogin,
      two_step: user?.hasTwoStep ?? false,
      organizations,
    })
  } catch (error) {
    return sendError(res, error)
  }
}
