import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketOrganizationBySlug } from '@/lib/api/self-hosted/metadata'
import { AUDIT_RETENTION_DAYS, listAudit, toAuditLog } from '@/lib/api/self-hosted/team/audit'
import { sendError } from '@/lib/api/self-hosted/team/request'
import { SERVER_ORGANIZATION_ID } from '@/lib/api/self-hosted/team/roles'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/** What happened in an organization. The proxy lets only its owners and administrators read it. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const organization = await getSocketOrganizationBySlug(String(req.query.slug))
    if (!organization) throw new TeamError(404, 'Organization not found')
    const rows = await listAudit({
      organizationId: organization.id,
      // Sign-ins and other server-wide entries are shown to whoever runs the server
      withServerWide: organization.id === SERVER_ORGANIZATION_ID,
      from: text(req.query.iso_timestamp_start),
      to: text(req.query.iso_timestamp_end),
    })
    return res
      .status(200)
      .json({ result: rows.map(toAuditLog), retention_period: AUDIT_RETENTION_DAYS })
  } catch (error) {
    return sendError(res, error)
  }
}
