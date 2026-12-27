import type { JwtPayload } from '@supabase/supabase-js'
import type { NextApiRequest, NextApiResponse } from 'next'

import { IS_PLATFORM } from '../constants'
import { apiAuthenticate } from './apiAuthenticate'
import { isResponseOk } from './isResponseOk'
import {
  getProjectStack,
  isProjectStackPaused,
  ProjectRemovedError,
  resolveProjectRef,
} from './self-hosted/metadata'
import { runWithProjectStack } from './self-hosted/project-stack'
import { withoutSecrets } from './self-hosted/team/redact'
import { requestRole } from './self-hosted/team/request'
import { ROLE } from './self-hosted/team/roles'
import { ResponseError, ResponseFailure } from '@/types'

// Lives in its own file, so that browser code can use it without the server-only parts below
export { isResponseOk } from './isResponseOk'

// The numbers of the server a project is on do not need the project to run either
const SERVER_NUMBERS = /^\/api\/platform\/infrastructure\/server-resources(\?.*)?$/
const PROJECT_ITSELF =
  /^\/api\/(platform\/(projects|props\/project)|v1\/projects)\/[^/]+(\/(pause|restore|transfer(\/preview)?|copy|status|api|api-keys|settings|databases|connection|branches|copies(\/[a-z]+)?|services|postgres|(webhooks|custom-domain)(\/[^?]*)?))?\/?(\?.*)?$/

// Purpose of this apiWrapper is to function like a global catchall for ANY errors
// It's a safety net as the API service should never drop, nor fail

async function apiWrapper(
  req: NextApiRequest,
  res: NextApiResponse,
  handler: (
    req: NextApiRequest,
    res: NextApiResponse,
    claims?: JwtPayload
  ) => Promise<NextApiResponse | Response | void>,
  options?: { withAuth: boolean }
): Promise<NextApiResponse | Response | void> {
  try {
    const { withAuth } = options || {}
    let claims: JwtPayload | undefined

    if (IS_PLATFORM && withAuth) {
      const response = await apiAuthenticate(req, res)
      if (!isResponseOk(response)) {
        return res.status(401).json({
          error: {
            message: `Unauthorized: ${response.error.message}`,
          },
        })
      }
      claims = response
    }

    // Self-hosted: a read-only member never gets secret keys, whatever route answers
    if (!IS_PLATFORM && requestRole(req) === ROLE.READ_ONLY) withoutSecrets(res)

    // Self-hosted: everything the handler calls talks to the stack of the project in the address
    // The address carries the project ID people see, which can change. Everything behind this
    // point works with the internal ID, which cannot.
    if (!IS_PLATFORM && typeof req.query?.ref === 'string' && req.query.ref !== 'default') {
      req.query.ref = await resolveProjectRef(req.query.ref)
    }
    const ref = !IS_PLATFORM && typeof req.query?.ref === 'string' ? req.query.ref : undefined
    if (ref && ref !== 'default') {
      const stack = await getProjectStack(ref)
      // A paused project has no services to ask. Only the routes about the project itself
      // (its details, keys, status, resume and delete) still answer.
      if (
        isProjectStackPaused(ref) &&
        !PROJECT_ITSELF.test(req.url ?? '') &&
        !SERVER_NUMBERS.test(req.url ?? '')
      ) {
        const message = 'This project is paused'
        return res.status(503).json({ message, error: { message } })
      }
      return runWithProjectStack(stack, () => handler(req, res, claims))
    }

    return handler(req, res, claims)
  } catch (error) {
    if (error instanceof ProjectRemovedError) {
      return res.status(404).json({ error: { message: error.message } })
    }
    return res.status(500).json({ error })
  }
}

export { apiWrapper }
export default apiWrapper
