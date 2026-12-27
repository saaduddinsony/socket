import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketOrganizations } from '@/lib/api/self-hosted/metadata'
import { getAccount, updateOwnProfile } from '@/lib/api/self-hosted/team/accounts'
import { type Caller, roleIn } from '@/lib/api/self-hosted/team/directory'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
import { DEFAULT_PROJECT } from '@/lib/constants/api'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** The signed-in person's own profile, and the organizations they belong to. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const caller = await requireCaller(req)
    switch (req.method) {
      case 'GET':
        return res.status(200).json(await profileOf(caller))
      case 'PATCH': {
        const { first_name, last_name, username, primary_email } = req.body || {}
        const account = await getAccount(caller.id)
        if (
          typeof primary_email === 'string' &&
          account &&
          primary_email.trim().toLowerCase() !== account.email
        ) {
          throw new TeamError(
            400,
            'The email address is what you sign in with and cannot be changed here. Ask an owner to invite the new address.'
          )
        }
        await updateOwnProfile(caller.id, { first_name, last_name, username })
        audit(req, caller, { action: 'profile.update' })
        return res.status(200).json(await profileOf(caller))
      }
      default:
        res.setHeader('Allow', ['GET', 'PATCH'])
        return res
          .status(405)
          .json({ data: null, error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    return sendError(res, error)
  }
}

async function profileOf(caller: Caller) {
  const [account, organizations] = await Promise.all([
    getAccount(caller.id),
    getSocketOrganizations(),
  ])
  return {
    // The id of the row is not used for anything; the dashboard wants a number
    id: 1,
    primary_email: account?.email ?? caller.email,
    username: account?.username ?? caller.email.split('@')[0],
    first_name: account?.first_name ?? '',
    last_name: account?.last_name ?? '',
    gotrue_id: caller.id,
    is_server_login: caller.isServerLogin,
    organizations: organizations
      .filter((org) => roleIn(caller, org.id) !== null)
      .map((org) => ({
        id: org.id,
        name: org.name,
        slug: org.slug,
        billing_email: org.billing_email,
        projects: [{ ...DEFAULT_PROJECT, connectionString: '' }],
      })),
  }
}
