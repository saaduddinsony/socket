import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  projectRefsOfOrganization,
  reviewDepartingAccess,
  revocableIds,
  revokeDepartingItems,
} from '@/lib/api/self-hosted/team/departing-access'
import { getDirectory, roleIn } from '@/lib/api/self-hosted/team/directory'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { atLeast, ROLE, SERVER_ORGANIZATION_ID } from '@/lib/api/self-hosted/team/roles'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * The tokens and apps a person who has lost rights left behind, for a remaining owner to look over.
 *   GET                              the lists, scoped to this organization
 *   POST { revoke: [{kind, id}] }    revoke the ones the owner chose
 * An administrator of one organization sees and can revoke only what reaches that organization's
 * projects; an administrator of the organization that runs the server sees the whole dashboard.
 * Nothing is revoked on its own: a running deployment may depend on one.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const slug = String(req.query.slug)
  const memberId = String(req.query.gotrue_id)

  try {
    const caller = await requireCaller(req)
    const directory = await getDirectory()
    const organizationId = directory.organizationBySlug.get(slug)
    if (organizationId === undefined) throw new TeamError(404, 'No such organization')
    if (!atLeast(roleIn(caller, organizationId), ROLE.ADMINISTRATOR)) {
      throw new TeamError(403, 'Only owners and administrators can review what a member left behind')
    }

    // The whole dashboard only for someone who runs the server; otherwise just this organization's
    // projects. An all-projects token reaches every organization, so it still shows here.
    const scope = atLeast(roleIn(caller, SERVER_ORGANIZATION_ID), ROLE.ADMINISTRATOR)
      ? ({ all: true } as const)
      : { projectRefs: await projectRefsOfOrganization(organizationId) }

    if (req.method === 'GET') {
      return res.status(200).json(await reviewDepartingAccess(memberId, scope, { forAdministrator: true }))
    }

    if (req.method === 'POST') {
      const chosen = Array.isArray(req.body?.revoke) ? req.body.revoke : null
      if (!chosen) throw new TeamError(400, 'Give the tokens and apps to revoke')
      // Only ids that are in the list this caller may see right now can be revoked, so an
      // administrator of one organization cannot revoke another's token by sending its id.
      const review = await reviewDepartingAccess(memberId, scope, { forAdministrator: true })
      const allowed = revocableIds(review)
      const items = chosen
        .filter(
          (item: any) =>
            (item?.kind === 'token' || item?.kind === 'app') &&
            Number.isFinite(Number(item?.id)) &&
            allowed.has(`${item.kind}:${Number(item.id)}`)
        )
        .map((item: any) => ({ kind: item.kind as 'token' | 'app', id: Number(item.id) }))
      const { revoked, failed } = await revokeDepartingItems(items)
      audit(req, caller, {
        action: 'access.revoke_departing',
        detail: { member: memberId, asked: chosen.length, allowed: items.length, revoked, failed },
      })
      return res.status(200).json({ revoked, failed })
    }

    res.setHeader('Allow', ['GET', 'POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    return sendError(res, error, req)
  }
}
