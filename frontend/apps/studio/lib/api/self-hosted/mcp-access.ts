// Who may use the MCP server, on which project, and whether it may write.
//
// AI coding tools read and run what a model decides, so the MCP server is read only unless
// the address says `read_only=false` and the caller is allowed to write.

import { bearerToken, grantAllows, verifyAccessToken } from './access-tokens'
import { hasValidDashboardCredentials, safeEqual } from './dashboard-auth'
import { callerAddresses, guardedLogin } from './login-guard'
import type { Caller } from './management/login-role'
import {
  getProjectStack,
  getSocketProjectByRef,
  ProjectRemovedError,
  resolveProjectRef,
} from './metadata'
import { verifyConnectionToken } from './oauth/server'
import { ACCESS_TOKEN_SHAPE } from './oauth/store'
import { firstKeyRole, hasOwnStack, type ProjectStack } from './project-stack'

export type McpAccess =
  | { ok: true; ref: string; stack: ProjectStack; readOnly: boolean; caller: Caller }
  | { ok: false; status: 401 | 403 | 404 | 503; message: string }

const NO_KEY =
  'Sign in, or send an access token or the service role key of this project as "Authorization: Bearer <key>"'

export async function resolveMcpAccess({
  headers,
  projectRef,
  readOnly,
  remoteAddress,
}: {
  headers: {
    authorization?: string | string[]
    apikey?: string | string[]
    'x-forwarded-for'?: string | string[]
  }
  /** The address the request came from, for counting wrong dashboard logins. */
  remoteAddress?: string | null
  /** The project in the address. Left out: the first project. */
  projectRef?: string
  /** What the address asked for. Left out: read only. */
  readOnly?: boolean
}): Promise<McpAccess> {
  let ref = projectRef || 'default'
  const authorization = Array.isArray(headers.authorization)
    ? headers.authorization[0]
    : headers.authorization
  // A dashboard login sent here is a sign-in attempt like any other: wrong ones are counted,
  // and nothing else in the request is looked at
  const sentLogin = /^Basic\s/i.test(authorization ?? '')
  const dashboardLogin =
    sentLogin &&
    guardedLogin(callerAddresses(headers['x-forwarded-for'], remoteAddress), () =>
      hasValidDashboardCredentials(authorization)
    ) === 'ok'
  if (sentLogin && !dashboardLogin) return { ok: false, status: 401, message: NO_KEY }
  const key = bearerToken(headers)
  if (!dashboardLogin && !key) return { ok: false, status: 401, message: NO_KEY }

  // A token from "Sign in with Socket". It belongs to one project and is good nowhere else:
  // shown at another project's address it counts as no key at all.
  const fromSignIn = !dashboardLogin && !!key && ACCESS_TOKEN_SHAPE.test(key)
  const connection = fromSignIn ? await verifyConnectionToken(key) : null
  // The address may carry the ID people see, or one the project had before
  ref = await resolveProjectRef(ref)
  if (fromSignIn && (!connection || connection.projectRef !== ref)) {
    return { ok: false, status: 401, message: NO_KEY }
  }

  // Look the caller up before the project, so that a stranger cannot tell which projects exist
  const grant = dashboardLogin || connection ? null : await verifyAccessToken(key)

  let stack: ProjectStack | null = null
  let paused = false
  try {
    const project = await getSocketProjectByRef(ref)
    if (project && (ref === 'default' || hasOwnStack(project))) {
      stack = await getProjectStack(ref)
      paused = project.status === 'INACTIVE' || project.status === 'PAUSING'
    }
  } catch (error) {
    if (!(error instanceof ProjectRemovedError)) throw error
  }

  const serviceKey = !dashboardLogin && !connection && !grant && !!key && !!stack?.serviceKey
  const isServiceKey = serviceKey && firstKeyRole(stack!, [key]) === 'service'
  if (!dashboardLogin && !connection && !grant && !isServiceKey) {
    return { ok: false, status: 401, message: NO_KEY }
  }

  const notFound = {
    ok: false as const,
    status: 404 as const,
    message: 'Project not found',
  }
  if (!stack) return notFound
  if (grant && !grantAllows(grant, 'database_read', ref)) {
    // A token for other projects gets the same answer as for a project that is not there
    return grant.projectRefs === null || grant.projectRefs.includes(ref)
      ? {
          ok: false,
          status: 403,
          message: 'This access token may not read the database',
        }
      : notFound
  }
  if (paused) return { ok: false, status: 503, message: 'This project is paused' }

  // An app that signed in writes only when the address asks for it and the person who
  // approved it allowed it. Otherwise it reads, without an error on every call.
  if (connection)
    return {
      ok: true,
      ref,
      stack,
      readOnly: !(readOnly === false && connection.mayWrite),
      caller: { app: connection.connectionId },
    }

  const wantsWrite = readOnly === false
  if (wantsWrite && grant && !grantAllows(grant, 'database_write', ref)) {
    return {
      ok: false,
      status: 403,
      message:
        'This access token is read only. Remove read_only=false from the address, or create a token that may write.',
    }
  }

  return {
    ok: true,
    ref,
    stack,
    readOnly: !wantsWrite,
    caller: grant ? { token: grant.id } : 'key',
  }
}
