import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  createSocketOrganization,
  getSocketOrganizations,
  InvalidOrganizationSlugError,
  OrganizationSlugTakenError,
} from '@/lib/api/self-hosted/metadata'
import { addOwner, assertMayBecomeOwner } from '@/lib/api/self-hosted/team/accounts'
import { roleIn } from '@/lib/api/self-hosted/team/directory'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGetAll(req, res)
    case 'POST':
      return handleCreate(req, res)
    default:
      res.setHeader('Allow', ['GET', 'POST'])
      res.status(405).json({ data: null, error: { message: `Method ${method} Not Allowed` } })
  }
}

const handleGetAll = async (req: NextApiRequest, res: NextApiResponse) => {
  try {
    const caller = await requireCaller(req)
    const orgs = await getSocketOrganizations()
    // Only the organizations this person belongs to
    return res.status(200).json(orgs.filter((org) => roleIn(caller, org.id) !== null))
  } catch (error: any) {
    return sendError(res, error)
  }
}

const handleCreate = async (req: NextApiRequest, res: NextApiResponse) => {
  const { name, slug } = req.body || {}
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: { message: 'Organization name is required' } })
  }
  if (slug !== undefined && typeof slug !== 'string') {
    return res.status(400).json({ error: { message: 'Organization slug must be text' } })
  }

  try {
    const caller = await requireCaller(req)
    // A passwordless company-only login would be locked out of an organization it owns while company
    // sign-in may not open owner logins, so refuse before the organization is made.
    await assertMayBecomeOwner(caller)
    const org = await createSocketOrganization({ name: name.trim(), slug })
    await addOwner(org.id, caller)
    audit(req, caller, {
      action: 'organization.create',
      organizationId: org.id,
      detail: { name: org.name },
    })
    return res.status(201).json(org)
  } catch (error: any) {
    // `message` at the top is what the dashboard's fetcher shows
    if (error instanceof InvalidOrganizationSlugError) {
      return res.status(400).json({ message: error.message, error: { message: error.message } })
    }
    if (error instanceof OrganizationSlugTakenError) {
      return res.status(409).json({ message: error.message, error: { message: error.message } })
    }
    return sendError(res, error)
  }
}
