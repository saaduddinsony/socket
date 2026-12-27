import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { AUDIT_RETENTION_DAYS, listAudit, toAuditLog } from '@/lib/api/self-hosted/team/audit'
import { requireCaller, sendError } from '@/lib/api/self-hosted/team/request'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/** What the caller did themselves. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const caller = await requireCaller(req)
    const rows = await listAudit({
      actorId: caller.id,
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
