import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketProjectByRef } from '@/lib/api/self-hosted/metadata'
import {
  copyProblem,
  getProjectCopy,
  ProjectCopyError,
  startProjectCopy,
} from '@/lib/api/self-hosted/project-copy'
import { ProvisionerError } from '@/lib/api/self-hosted/project-stack'
import { requireAdministratorOf } from '@/lib/api/self-hosted/team/request'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * GET   whether the project can be copied, and how far the newest copy of it is
 * POST  makes a copy: { name, organization_slug? }
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  try {
    switch (req.method) {
      case 'GET': {
        const project = await getSocketProjectByRef(ref)
        if (!project) throw new ProjectCopyError('This project does not exist.', 404)
        return res
          .status(200)
          .json({ problem: await copyProblem(project), copy: await getProjectCopy(ref) })
      }
      case 'POST': {
        const { name, organization_slug: organizationSlug } = req.body ?? {}
        if (typeof name !== 'string') throw new ProjectCopyError('The new project needs a name')
        if (organizationSlug !== undefined && typeof organizationSlug !== 'string') {
          throw new ProjectCopyError('organization_slug must be the slug of an organization')
        }
        if (organizationSlug) await requireAdministratorOf(req, organizationSlug)
        return res.status(202).json({ copy: await startProjectCopy({ ref, name, organizationSlug }) })
      }
      default:
        res.setHeader('Allow', ['GET', 'POST'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error: any) {
    const status =
      error instanceof ProjectCopyError ||
      error instanceof ProvisionerError ||
      error instanceof TeamError
        ? error.status
        : 500
    const message = error?.message || 'The project could not be copied'
    return res.status(status).json({ message, error: { message } })
  }
}
