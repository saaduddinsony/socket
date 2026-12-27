import { components } from 'api-types'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketProjectByRef } from '@/lib/api/self-hosted/metadata'
import {
  getPostgrestSettings,
  type PostgrestSettings,
  updatePostgrestSettings,
} from '@/lib/api/self-hosted/postgrest-config'
import { hasOwnStack, stackEnv } from '@/lib/api/self-hosted/project-stack'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json(await respond(req, await getPostgrestSettings()))
      case 'PATCH': {
        const body = req.body ?? {}
        const saved = await updatePostgrestSettings({
          schemas: body.db_schema,
          extraSearchPath: body.db_extra_search_path,
          maxRows: body.max_rows,
        })
        return res.status(200).json(await respond(req, saved))
      }
      default:
        return methodNotAllowed(res, req.method, ['GET', 'PATCH'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}

async function respond(
  req: NextApiRequest,
  settings: PostgrestSettings
): Promise<components['schemas']['GetPostgrestConfigResponse']> {
  const ref = (typeof req.query.ref === 'string' ? req.query.ref : req.query.ref?.[0]) || 'default'
  let schemas = settings.schemas
  let extraSearchPath = settings.extraSearchPath
  let jwtSecret =
    stackEnv().AUTH_JWT_SECRET ?? 'super-secret-jwt-token-with-at-least-32-characters-long'

  // A project of the old kind is a schema in the default database. Its pages work on that
  // schema, so it is listed first, as before.
  try {
    const project = ref === 'default' ? null : await getSocketProjectByRef(ref)
    if (project && !hasOwnStack(project)) {
      const own = project.db_schema || `project_${project.ref.replace(/[^a-zA-Z0-9_]/g, '_')}`
      schemas = [own, ...schemas.filter((name) => name !== own)]
      extraSearchPath = [own, ...extraSearchPath.filter((name) => name !== own)]
      if (project.jwt_secret) jwtSecret = project.jwt_secret
    }
  } catch (error) {
    console.warn(`Could not load the project ${ref} for its Data API settings:`, error)
  }

  return {
    db_anon_role: 'anon',
    db_extra_search_path: extraSearchPath.join(', '),
    db_schema: schemas.join(', '),
    jwt_secret: jwtSecret,
    max_rows: settings.maxRows,
    role_claim_key: '.role',
  }
}
