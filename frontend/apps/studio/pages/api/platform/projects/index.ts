import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { ClusterError } from '@/lib/api/self-hosted/cluster'
import { ProvisionerError } from '@/lib/api/self-hosted/project-stack'
import { postgresMajorFrom } from '@/lib/postgres-versions'
import {
  createSocketProject,
  getSocketProjects,
  InvalidProjectIdError,
  ProjectIdTakenError,
  publicProjectId,
  withPublicProjectId,
} from '@/lib/api/self-hosted/metadata'
import { PROJECT_REST_URL } from '@/lib/constants/api'

import {
  getSocketOrganizationBySlug,
  DEFAULT_ORGANIZATION_SLUG,
} from '@/lib/api/self-hosted/metadata'
import { roleIn } from '@/lib/api/self-hosted/team/directory'
import { requireCaller } from '@/lib/api/self-hosted/team/request'
import { atLeast, ROLE } from '@/lib/api/self-hosted/team/roles'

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
      res.status(405).json({
        data: null,
        error: { message: `Method ${method} Not Allowed` },
      })
  }
}

const handleGetAll = async (req: NextApiRequest, res: NextApiResponse) => {
  try {
    const caller = await requireCaller(req)
    // Only the projects of organizations this person belongs to
    const rawProjects = (await getSocketProjects()).filter(
      (project) => roleIn(caller, project.organization_id) !== null
    )
    const projects = rawProjects.map((p) => ({
      id: p.id,
      ref: publicProjectId(p),
      name: p.name,
      organization_id: p.organization_id,
      cloud_provider: p.cloud_provider || 'localhost',
      status: p.status || 'ACTIVE_HEALTHY',
      region: p.region || 'local',
      inserted_at: p.inserted_at || new Date().toISOString(),
      is_branch: false,
      databases: [],
      connectionString: '',
      restUrl: PROJECT_REST_URL,
    }))

    // If caller requests Version 2 or includes limit, return paginated envelope
    const isVersion2 = req.headers.version === '2' || req.query.limit !== undefined
    if (isVersion2) {
      return res.status(200).json({
        pagination: {
          count: projects.length,
          limit: Number(req.query.limit) || 100,
          offset: Number(req.query.offset) || 0,
        },
        projects,
      })
    }

    return res.status(200).json(projects)
  } catch (error: any) {
    return res.status(500).json({ error: { message: error.message || 'Failed to list projects' } })
  }
}

const handleCreate = async (req: NextApiRequest, res: NextApiResponse) => {
  const { name, organization_slug, organizationSlug, ref, server_id, postgres_engine } =
    req.body || {}
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: { message: 'Project name is required' } })
  }

  try {
    // The proxy only knows that the caller administers some organization. It must be this one.
    const caller = await requireCaller(req)
    const organization = await getSocketOrganizationBySlug(
      organization_slug || organizationSlug || DEFAULT_ORGANIZATION_SLUG
    )
    if (!organization || !atLeast(roleIn(caller, organization.id), ROLE.ADMINISTRATOR)) {
      const message = 'Only owners and administrators of an organization create projects in it'
      return res.status(403).json({ message, error: { message } })
    }

    const project = await createSocketProject({
      name: name.trim(),
      organizationSlug: organization_slug || organizationSlug,
      // The project ID. Left out, one is made from the name.
      slug: typeof ref === 'string' && ref.trim() ? ref : undefined,
      serverId: typeof server_id === 'string' && /^srv_[a-f0-9]{12}$/.test(server_id) ? server_id : null,
      postgres: postgresMajorFrom(postgres_engine),
    })

    const { db_password: _dbPassword, ...publicProject } = withPublicProjectId(project)
    return res.status(201).json({
      ...publicProject,
      connectionString: '',
      restUrl: PROJECT_REST_URL,
    })
  } catch (error: any) {
    const status =
      error instanceof ProvisionerError || error instanceof ClusterError
        ? error.status
        : error instanceof InvalidProjectIdError
          ? 400
          : error instanceof ProjectIdTakenError
            ? 409
            : 500
    return res.status(status).json({
      // The dashboard shows `message`; `error` is what the other routes answer with
      message: error.message || 'Failed to create project',
      error: { message: error.message || 'Failed to create project' },
    })
  }
}
