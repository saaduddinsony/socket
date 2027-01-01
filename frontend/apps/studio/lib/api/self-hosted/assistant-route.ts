import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '../apiWrapper'
import { requireCaller, roleForProject, sendError } from './team/request'
import { TeamError } from './team/team-error'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * A route of the SQL and code assistants. They name the project in the body and not in the
 * address, where the proxy and `apiWrapper` look for it: what they read about tables and policies
 * comes from the database of that project, for people who may see the project.
 */
export const assistantRoute =
  (handler: Parameters<typeof apiWrapper>[2]) =>
  async (req: NextApiRequest, res: NextApiResponse) => {
    if (!IS_PLATFORM) {
      let body = req.body
      try {
        if (typeof body === 'string') body = JSON.parse(body)
      } catch {
        return res.status(400).json({ error: { message: 'The request is not valid JSON' } })
      }
      const ref = body?.projectRef
      if (typeof ref !== 'string' || !/^[a-z0-9-]{1,64}$/.test(ref)) {
        return res.status(400).json({ error: { message: 'A project is needed' } })
      }
      try {
        const caller = await requireCaller(req)
        if ((await roleForProject(caller.id, ref)) === null) throw new TeamError(404, 'Not found')
      } catch (error) {
        return sendError(res, error)
      }
      req.query.ref = ref
    }
    return apiWrapper(req, res, handler, { withAuth: true })
  }
