// The operator API: for a program of whoever runs this server, such as one that lets people
// sign up. It makes organizations, limits and suspends them, and reads what they used. It
// never hands out keys, passwords or data of a project.
//
//   GET    /organizations                       all of them, with limits, people and projects
//   POST   /organizations                       { name, email, limits? }  answers an invitation for the owner
//   GET    /organizations/{slug}
//   PATCH  /organizations/{slug}                { name?, limits? }
//   DELETE /organizations/{slug}                only without projects
//   POST   /organizations/{slug}/invitations    { email }  another link for an owner
//   POST   /organizations/{slug}/suspend        { message? }  its projects stop, its data stays
//   POST   /organizations/{slug}/resume
//   DELETE /projects/{id}                       as in the dashboard: the data is kept for 7 days
//   GET    /usage?from=2027-01-01&to=2027-01-31
//
// Off until SOCKET_OPERATOR_TOKEN is set. Guide: docs/operator-api.md

import crypto from 'node:crypto'
import type { NextApiRequest, NextApiResponse } from 'next'

import { callerAddresses, isLockedOut, LOCKED_MESSAGE, recordFailedLogin } from '../login-guard'
import {
  createSocketOrganization,
  deleteSocketOrganization,
  deleteSocketProject,
  getSocketOrganizationBySlug,
  getSocketProjectByRef,
  InvalidOrganizationSlugError,
  OrganizationSlugTakenError,
  resolveProjectRef,
  type SocketOrganization,
  updateSocketOrganization,
} from '../metadata'
import {
  LimitError,
  listOrganizationStates,
  NO_LIMITS,
  organizationState,
  query,
  readLimits,
  saveLimits,
  saveSuspension,
} from '../organization-limits'
import { createInvitation, listInvitations } from '../team/accounts'
import { recordAudit } from '../team/audit'
import { SERVER_LOGIN_CALLER } from '../team/directory'
import { ROLE, SERVER_LOGIN_ID } from '../team/roles'
import { TeamError } from '../team/team-error'
import { separationOf } from './separation'
import { projectPlaces, settleSuspension, tellAgain } from './tick'
import { readUsage } from './usage'

/** The organization that runs the server. Socket itself lives in it. */
const SERVER_ORGANIZATION_ID = 1
const LEAST_TOKEN = 32

class OperatorError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

const hash = (text: string) => crypto.createHash('sha256').update(text).digest()

export function assertOperator(authorization: string | undefined, token = process.env.SOCKET_OPERATOR_TOKEN) {
  if (!token) throw new OperatorError(404, 'Not found')
  if (token.length < LEAST_TOKEN) {
    throw new OperatorError(503, `SOCKET_OPERATOR_TOKEN needs at least ${LEAST_TOKEN} characters`)
  }
  const shown = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1] ?? ''
  if (!crypto.timingSafeEqual(hash(shown), hash(token))) throw new OperatorError(401, 'Unauthorized')
}

/** Who was invited and came. The server's own login is in every organization and not listed. */
async function people() {
  return query<{ organization_id: number; email: string; role: number }>({
    query: `SELECT organization_id, primary_email AS email, role_id AS role
            FROM _socket_metadata.organization_members
            WHERE gotrue_id <> '${SERVER_LOGIN_ID}' ORDER BY id`,
  })
}

async function describe(slug?: string) {
  const [organizations, states, members, projects] = await Promise.all([
    query<{ id: number; slug: string; name: string; created_at: string }>({
      query: `SELECT id, slug, name, created_at FROM _socket_metadata.organizations
              ${slug ? 'WHERE slug = $1' : ''} ORDER BY id`,
      parameters: slug ? [slug] : undefined,
    }),
    listOrganizationStates(),
    people(),
    query<{ ref: string; id: string; name: string; status: string; organization_id: number; branch_of: string | null; server_id: string | null }>({
      query: `SELECT ref, coalesce(slug, ref) AS id, name, status, organization_id, branch_of, server_id
              FROM _socket_metadata.projects WHERE removed_at IS NULL ORDER BY id`,
    }),
  ])
  const ids = new Set(organizations.map(({ id }) => Number(id)))
  const separate = await separationOf(projects.filter((project) => ids.has(Number(project.organization_id))))
  return organizations.map((organization) => {
    const mine = ({ organization_id }: { organization_id: number }) =>
      Number(organization_id) === Number(organization.id)
    const state = states.get(Number(organization.id))
    return {
      id: Number(organization.id),
      slug: organization.slug,
      name: organization.name,
      created_at: organization.created_at,
      runs_this_server: Number(organization.id) === SERVER_ORGANIZATION_ID,
      limits: state?.limits ?? NO_LIMITS,
      suspended_at: state?.suspendedAt ?? null,
      message: state?.message ?? null,
      members: members.filter(mine).map(({ email, role }) => ({ email, role: Number(role) })),
      // `ref` is what the days of /usage are listed under
      projects: projects.filter(mine).map(({ organization_id: _, server_id: _server, ...project }) => ({
        ...project,
        separate: separate.get(project.ref) ?? null,
      })),
    }
  })
}

const text = (value: unknown, name: string, most = 200) => {
  if (typeof value !== 'string' || !value.trim() || value.length > most) {
    throw new OperatorError(400, `${name} must be text of at most ${most} characters`)
  }
  return value.trim()
}

async function organizationOf(slug: string): Promise<SocketOrganization> {
  const organization = await getSocketOrganizationBySlug(slug)
  // The getter answers with the first organization for some old names. Here only its own counts.
  if (!organization || organization.slug !== slug) throw new OperatorError(404, 'There is no such organization')
  return organization
}

function notOurs(organization: SocketOrganization) {
  if (Number(organization.id) === SERVER_ORGANIZATION_ID) {
    throw new OperatorError(409, 'This organization runs the server. It has no limits and cannot be suspended or deleted.')
  }
  return organization
}

/** Where the owner chooses a password. The address in front of it is the dashboard's. */
const joinPath = (slug: string, token: string) => `/join?slug=${encodeURIComponent(slug)}&token=${token}`

async function invite(organization: SocketOrganization, email: unknown) {
  const invitation = await createInvitation(SERVER_LOGIN_CALLER, organization.slug, email, ROLE.OWNER)
  return {
    email: invitation.invited_email,
    path: joinPath(organization.slug, invitation.token),
    expires_at: invitation.expires_at,
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

type Answer = [status: number, body: unknown, action?: { name: string; organizationId?: number; detail?: Record<string, unknown> }]

export async function operatorRequest(
  method: string,
  parts: string[],
  body: Record<string, unknown>,
  search: Record<string, unknown>
): Promise<Answer> {
  const route = `${method} ${parts[0]}${parts.length > 1 ? '/{id}' : ''}${parts[2] ? `/${parts[2]}` : ''}`
  if (parts.length > 3) throw new OperatorError(404, 'Not found')

  switch (route) {
    case 'GET organizations':
      return [200, { organizations: await describe() }]

    case 'POST organizations': {
      const name = text(body.name, 'name', 100)
      const email = text(body.email, 'email')
      const limits = readLimits(body.limits)
      const organization = await createSocketOrganization({ name })
      try {
        // Limits first: nobody can be in it before they count
        await saveLimits(Number(organization.id), limits)
        const invitation = await invite(organization, email)
        const [described] = await describe(organization.slug)
        return [201, { ...described, invitation }, { name: 'organization.create', organizationId: organization.id, detail: { name } }]
      } catch (error) {
        await deleteSocketOrganization(organization.slug).catch(() => {})
        throw error
      }
    }

    case 'GET organizations/{id}': {
      const organization = await organizationOf(parts[1])
      const [described] = await describe(organization.slug)
      const invitations = (await listInvitations(organization.slug)).map(({ invited_email, expires_at }) => ({
        email: invited_email,
        expires_at,
      }))
      return [200, { ...described, invitations }]
    }

    case 'PATCH organizations/{id}': {
      const organization = notOurs(await organizationOf(parts[1]))
      const id = Number(organization.id)
      const limits = readLimits(body.limits, (await organizationState(id)).limits)
      if (body.name !== undefined) await updateSocketOrganization(organization.slug, { name: text(body.name, 'name', 100) })
      if (body.limits !== undefined) {
        await saveLimits(id, limits)
        tellAgain()
      }
      const [described] = await describe(organization.slug)
      return [200, described, { name: 'organization.update', organizationId: id, detail: { limits } }]
    }

    case 'DELETE organizations/{id}': {
      const organization = notOurs(await organizationOf(parts[1]))
      const [described] = await describe(organization.slug)
      if (described.projects.length) {
        throw new OperatorError(409, `This organization still has projects: ${described.projects.map(({ id }) => id).join(', ')}`)
      }
      await deleteSocketOrganization(organization.slug)
      return [200, { slug: organization.slug, deleted: true }, { name: 'organization.delete', detail: { name: organization.name } }]
    }

    case 'POST organizations/{id}/invitations': {
      const organization = notOurs(await organizationOf(parts[1]))
      return [201, await invite(organization, text(body.email, 'email')), { name: 'member.invite', organizationId: organization.id }]
    }

    case 'POST organizations/{id}/suspend':
    case 'POST organizations/{id}/resume': {
      const organization = notOurs(await organizationOf(parts[1]))
      const id = Number(organization.id)
      const suspend = parts[2] === 'suspend'
      const message = suspend && body.message !== undefined ? text(body.message, 'message', 500) : null
      await saveSuspension(id, suspend ? { message } : null)
      // Stopping and starting takes a while. What is not done now is done within a minute.
      void projectPlaces()
        .then(async (places) => settleSuspension(await organizationState(id), places))
        .catch((error) => console.error(`Could not ${parts[2]} organization ${id} at once:`, error))
      const [described] = await describe(organization.slug)
      return [202, described, { name: `organization.${parts[2]}`, organizationId: id }]
    }

    case 'DELETE projects/{id}': {
      const ref = await resolveProjectRef(parts[1])
      const project = await getSocketProjectByRef(ref)
      if (!project || project.ref !== ref || project.removed_at) throw new OperatorError(404, 'There is no such project')
      if (Number(project.organization_id) === SERVER_ORGANIZATION_ID) {
        throw new OperatorError(409, 'This project belongs to the organization that runs the server')
      }
      await deleteSocketProject(ref)
      return [200, { id: parts[1], deleted: true }, { name: 'project.delete', organizationId: project.organization_id, detail: { ref } }]
    }

    case 'GET usage': {
      const today = new Date().toISOString().slice(0, 10)
      const from = String(search.from ?? today)
      const to = String(search.to ?? today)
      if (![from, to].every((day) => DAY.test(day) && !Number.isNaN(Date.parse(day)))) {
        throw new OperatorError(400, 'from and to must be days, such as 2027-01-31')
      }
      return [200, { from, to, days: await readUsage(from, to) }]
    }
  }
  throw new OperatorError(404, 'Not found')
}

const statusOf = (error: unknown) => {
  if (error instanceof OperatorError || error instanceof TeamError || error instanceof LimitError) return error.status
  if (error instanceof InvalidOrganizationSlugError) return 400
  if (error instanceof OrganizationSlugTakenError) return 409
  return 500
}

export async function handleOperator(req: NextApiRequest, res: NextApiResponse) {
  const addresses = callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress)
  try {
    if (isLockedOut(addresses)) return res.status(429).json({ message: LOCKED_MESSAGE })
    try {
      assertOperator(req.headers.authorization)
    } catch (error) {
      if (error instanceof OperatorError && error.status === 401) recordFailedLogin(addresses)
      throw error
    }
    const parts = ([] as string[]).concat(req.query.path ?? [])
    const [status, body, action] = await operatorRequest(req.method ?? 'GET', parts, req.body || {}, req.query)
    if (action) {
      recordAudit({
        actorId: null,
        actorEmail: 'Operator API',
        actorRole: null,
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        ip: addresses.claimed,
        status,
        action: action.name,
        organizationId: action.organizationId,
        detail: action.detail,
      })
    }
    return res.status(status).json(body)
  } catch (error) {
    const status = statusOf(error)
    if (status === 500) console.error('Operator API:', error)
    return res.status(status).json({ message: status === 500 ? 'Something went wrong on the server' : (error as Error).message })
  }
}
