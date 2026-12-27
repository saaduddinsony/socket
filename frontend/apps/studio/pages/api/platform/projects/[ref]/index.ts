import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  deleteSocketProject,
  getSocketProjectByRef,
  InvalidProjectIdError,
  ProjectIdTakenError,
  updateSocketProject,
  withPublicProjectId,
} from '@/lib/api/self-hosted/metadata'
import { DEFAULT_PROJECT, PROJECT_REST_URL } from '@/lib/constants/api'
import {
  hasOwnStack,
  projectContainerHost,
  stackEnv,
  stackOfProject,
  stackRestUrl,
} from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGet(req, res)
    case 'PATCH':
      return handlePatch(req, res)
    case 'DELETE':
      return handleDelete(req, res)
    default:
      res.setHeader('Allow', ['GET', 'PATCH', 'DELETE'])
      res.status(405).json({
        data: null,
        error: { message: `Method ${method} Not Allowed` },
      })
  }
}

const handleGet = async (req: NextApiRequest, res: NextApiResponse) => {
  const ref = req.query.ref as string

  try {
    const project = await getSocketProjectByRef(ref)
    if (!project) {
      return res.status(404).json({ error: { message: 'Project not found' } })
    }

    const dbHost = process.env.POSTGRES_PUBLIC_HOST || process.env.POSTGRES_HOST || 'localhost'
    const dbPort = process.env.POSTGRES_PORT || '5432'
    const dbUser = process.env.POSTGRES_USER || 'postgres'
    const dbPassword = stackEnv().POSTGRES_PASSWORD || ''
    const dbName = process.env.POSTGRES_DB || 'postgres'
    const connectionString = dbPassword
      ? `postgresql://${dbUser}:${encodeURIComponent(dbPassword)}@${dbHost}:${dbPort}/${dbName}`
      : `postgresql://${dbUser}:[YOUR-PASSWORD]@${dbHost}:${dbPort}/${dbName}`

    const anonKey = project.anon_key || stackEnv().SUPABASE_ANON_KEY || ''
    const serviceKey = project.service_role_key || stackEnv().SUPABASE_SERVICE_KEY || ''

    // The database password stays on the server
    const { db_password: _dbPassword, ...publicProject } = withPublicProjectId(project)
    const ownStack = hasOwnStack(project)

    const response = {
      ...DEFAULT_PROJECT,
      ...publicProject,
      is_branch_enabled: true,
      // Set on a branch with a stack of its own: the project it was branched from
      ...(project.branch_of ? { parent_project_ref: project.branch_of } : {}),
      // A project's own database listens inside Socket's network only
      connectionString: ownStack
        ? `postgresql://postgres:[YOUR-PASSWORD]@${projectContainerHost(ref, 'db')}:5432/${dbName}`
        : connectionString,
      restUrl: stackRestUrl(),
      service_api_keys: [
        {
          api_key: serviceKey,
          name: 'service_role key',
          tags: 'service_role',
        },
        {
          api_key: anonKey,
          name: 'anon key',
          tags: 'anon',
        },
      ],
    }

    return res.status(200).json(response)
  } catch (error: any) {
    return res.status(500).json({ error: { message: error.message || 'Failed to get project' } })
  }
}

const handlePatch = async (req: NextApiRequest, res: NextApiResponse) => {
  const ref = req.query.ref as string
  const { name, ref: nextId } = req.body || {}
  const hasName = typeof name === 'string' && !!name.trim()
  const hasId = typeof nextId === 'string' && !!nextId.trim()

  if (name !== undefined && !hasName) {
    return res.status(400).json({ error: { message: 'Project name is required' } })
  }
  if (!hasName && !hasId) {
    return res.status(400).json({
      error: { message: 'Send a project name, a project ID or both' },
    })
  }

  try {
    const project = await updateSocketProject(ref, {
      name: hasName ? name : undefined,
      slug: hasId ? nextId.trim() : undefined,
    })
    const { db_password: _dbPassword, ...updated } = withPublicProjectId(project)
    return res.status(200).json({
      ...DEFAULT_PROJECT,
      ...updated,
      connectionString: '',
      // The address as it is after this change, not as the request found it
      restUrl: stackRestUrl(hasOwnStack(project) ? stackOfProject(project) : undefined),
    })
  } catch (error: any) {
    const status =
      error instanceof InvalidProjectIdError
        ? 400
        : error instanceof ProjectIdTakenError
          ? 409
          : 500
    const message = error.message || 'Failed to update project'
    return res.status(status).json({ message, error: { message } })
  }
}

const handleDelete = async (req: NextApiRequest, res: NextApiResponse) => {
  const ref = req.query.ref as string

  if (ref === 'default') {
    return res.status(400).json({ error: { message: 'Cannot delete the default project' } })
  }

  try {
    await deleteSocketProject(ref)
    return res.status(200).json({ success: true })
  } catch (error: any) {
    return res.status(500).json({
      error: { message: error.message || 'Failed to delete project' },
    })
  }
}
