/** What API routes use to learn who is asking, and to answer and record in one way. */
import type { NextApiRequest, NextApiResponse } from 'next'

import { CALLER_HEADER, isDashboardAuthEnabled, readCallerHeader } from '../dashboard-auth'
import { callerAddresses } from '../login-guard'
import { getSocketOrganizationBySlug } from '../metadata'
import { LimitError } from '../organization-limits'
import { projectRoleOf } from './access-rules'
import { actionName, type AuditEntry, recordAudit } from './audit'
import {
  bestRole,
  type Caller,
  callerOf,
  getDirectory,
  roleIn,
  SERVER_LOGIN_CALLER,
} from './directory'
import { atLeast, isRole, ROLE, type Role, ROLE_HEADER, roleName, SERVER_LOGIN_ID } from './roles'
import { TeamError } from './team-error'

/**
 * The person behind a request, as established by the proxy. Null when nobody is signed in.
 * A server without a dashboard login is open, as it always was, and everyone is its owner.
 */
export async function callerFromRequest(req: NextApiRequest): Promise<Caller | null> {
  if (!isDashboardAuthEnabled()) {
    try {
      return callerOf(await getDirectory(), SERVER_LOGIN_ID) ?? SERVER_LOGIN_CALLER
    } catch {
      return SERVER_LOGIN_CALLER
    }
  }
  const id = readCallerHeader(req.headers[CALLER_HEADER])
  if (!id) return null
  try {
    return callerOf(await getDirectory(), id)
  } catch (error) {
    if (id === SERVER_LOGIN_ID) return SERVER_LOGIN_CALLER
    throw error
  }
}

export async function requireCaller(req: NextApiRequest): Promise<Caller> {
  const caller = await callerFromRequest(req)
  if (!caller) throw new TeamError(401, 'Sign in first')
  return caller
}

/**
 * For a request that names a second organization in its body, such as the one a project moves
 * to. The proxy knows only what is in the address.
 */
export async function requireAdministratorOf(req: NextApiRequest, slug: string): Promise<void> {
  const caller = await requireCaller(req)
  const organization = await getSocketOrganizationBySlug(slug)
  if (!organization || !atLeast(roleIn(caller, organization.id), ROLE.ADMINISTRATOR)) {
    throw new TeamError(
      403,
      'Only owners and administrators of an organization can put a project in it'
    )
  }
}

/** The caller's role for what this request is about, as worked out by the proxy. */
export function requestRole(req: NextApiRequest): Role | null {
  if (!isDashboardAuthEnabled()) return 1
  const value = Number(req.headers[ROLE_HEADER])
  return isRole(value) ? value : null
}

/**
 * The role someone has for a project right now: that of its organization. Null when they are
 * not a member, were removed, or the project does not exist. For code that acts for a person
 * later, without a request of theirs at hand (a token they approved, a scheduled job).
 */
export async function roleForProject(userId: string, projectRef: string): Promise<Role | null> {
  const directory = await getDirectory()
  const caller = callerOf(directory, userId)
  const organizationId = directory.organizationByProject.get(projectRef)
  if (!caller || organizationId === undefined) return null
  return projectRoleOf(caller, organizationId, projectRef, directory)
}

export const ipOf = (req: NextApiRequest) =>
  callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress).claimed

export function audit(
  req: NextApiRequest,
  caller: Caller | null,
  entry: Omit<AuditEntry, 'actorId' | 'actorEmail' | 'ip'> & { actorEmail?: string | null }
): void {
  recordAudit({
    actorId: caller?.id ?? null,
    actorEmail: caller?.email || null,
    actorRole: caller ? roleName(requestRole(req) ?? bestRole(caller)) : null,
    method: req.method,
    path: (req.url ?? '').split('?')[0],
    ip: ipOf(req),
    ...entry,
  })
}

/**
 * Answers with a refusal's own status and message, and with 500 for anything unexpected.
 * With `req`, a refused change is written to the audit log: these routes record what they do
 * themselves, so the proxy leaves them out.
 */
export function sendError(res: NextApiResponse, error: unknown, req?: NextApiRequest) {
  if (error instanceof TeamError || error instanceof LimitError) {
    if (req && req.method !== 'GET') {
      const refusal = { status: error.status, detail: { refused: error.message } }
      callerFromRequest(req)
        .catch(() => null)
        .then((caller) =>
          audit(req, caller, {
            action: actionName(req.method ?? '', (req.url ?? '').split('?')[0]),
            ...refusal,
          })
        )
    }
    return res
      .status(error.status)
      .json({ message: error.message, error: { message: error.message } })
  }
  console.error(error)
  const message = 'Something went wrong on the server'
  return res.status(500).json({ message, error: { message } })
}
