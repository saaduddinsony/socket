// The management API: the part of Supabase's management API that the Supabase CLI and the
// Supabase provider for Terraform need, answered by Socket at /v1.
//
// A request carries an access token ("Authorization: Bearer sbp_..."). Each route names the
// permission it needs; a token limited to some projects is refused on every other one, and
// does not even learn that the others exist.
//
// Routes the CLI can call but Socket has nothing behind answer 501 with a sentence that says
// so, never an empty success.

import type { NextApiRequest, NextApiResponse } from 'next'

import {
  type AccessTokenGrant,
  bearerToken,
  grantAllows,
  grantCoversProject,
  verifyAccessToken,
} from '../access-tokens'
import {
  activateCustomDomain,
  addCustomDomain,
  CustomDomainError,
  getCustomDomainInfo,
  recheckCustomDomain,
  removeCustomDomain,
} from '../custom-domains'
import { toSupabaseHostname } from '../custom-domains/supabase-shape'
import { AuthConfigError } from '../auth-config'
import { generateTypescriptTypes } from '../generate-types'
import {
  createSocketProject,
  deleteSocketProject,
  getProjectStack,
  getSocketOrganizations,
  getSocketProjects,
  getSocketUserProfile,
  refreshSocketProjectStatus,
  syncGatewayKeys,
  updateSocketProject,
  type SocketOrganization,
  type SocketProject,
} from '../metadata'
import { applyAndTrackMigrations, listMigrationVersions } from '../migrations'
import { bannedIpv4, removeBans } from '../network-bans'
import { getPoolerStatus } from '../pooler'
import { recordAudit } from '../team/audit'
import { SettingsError } from '../project-settings'
import {
  hasOwnStack,
  ProvisionerError,
  runWithDefaultStack,
  runWithProjectStack,
} from '../project-stack'
import { executeProjectSql } from '../project-role'
import { ReadOnlyAccessError } from '../read-only-access'
import { executeReadOnlySql } from '../read-only-sql'
import { pgMetaHeaders } from '../util'
import { cliRefOf, findByAnyRef } from './cli-ref'
import { functionsRoutes } from './functions-routes'
import { createLoginRole } from './login-role'
import { readRoutes } from './read-routes'
import { ManagementError, type Answer, type Route } from './types'
import { settingsRoutes } from './settings-routes'
import { ResponseError } from '@/types'

export { ManagementError }

// A supabase/postgres image the CLI can start for `db diff`, by the version the database
// reports. The CLI puts this after "supabase/postgres:", so it must be a published tag;
// an unknown version is left empty and the CLI then uses its own default.
const POSTGRES_IMAGE_TAG: Record<string, string> = {
  '15.8': '15.8.1.085',
  '17.6': '17.6.1.136',
}

const STATUSES = new Set([
  'INACTIVE',
  'ACTIVE_HEALTHY',
  'ACTIVE_UNHEALTHY',
  'COMING_UP',
  'UNKNOWN',
  'GOING_DOWN',
  'INIT_FAILED',
  'REMOVED',
  'RESTORING',
  'UPGRADING',
  'PAUSING',
])

const organizationOf = (project: SocketProject, organizations: SocketOrganization[]) =>
  organizations.find((organization) => organization.id === project.organization_id)

/** Where the database can be reached from outside the server, when the operator said so. */
function publicDatabaseHost(project: SocketProject): string | null {
  if (project.ref !== 'default') return null
  const host = (process.env.SOCKET_DB_PUBLIC_HOST ?? '').trim().toLowerCase()
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)
    ? host
    : null
}

function presentProject(
  project: SocketProject,
  organizations: SocketOrganization[],
  databaseVersion = ''
) {
  const organization = organizationOf(project, organizations)
  const ref = cliRefOf(project.ref)
  return {
    id: ref,
    ref,
    // Socket's own ID of the project, as the dashboard and the API addresses use it
    socket_ref: project.ref,
    organization_id: organization?.slug ?? '',
    organization_slug: organization?.slug ?? '',
    name: project.name,
    region: project.region || 'local',
    created_at: new Date(project.inserted_at).toISOString(),
    status: STATUSES.has(project.status) ? project.status : 'UNKNOWN',
    database: {
      host: publicDatabaseHost(project) ?? '',
      version: databaseVersion,
      postgres_engine: databaseVersion.split('.')[0] ?? '',
      release_channel: 'ga',
    },
  }
}

/** A project the management API can work on: the first one, or one with its own stack. */
const hasOwnDatabase = (project: SocketProject) => project.ref === 'default' || hasOwnStack(project)

async function visibleProjects(grant: AccessTokenGrant) {
  const projects = await getSocketProjects()
  return projects.filter(
    (project) => hasOwnDatabase(project) && grantCoversProject(grant, project.ref)
  )
}

async function databaseVersion(): Promise<string> {
  const { data } = await executeProjectSql<{ server_version: string }>({
    query: 'show server_version',
    readOnly: true,
  })
  const reported = data?.[0]?.server_version ?? ''
  const short = /^\d+\.\d+/.exec(reported)?.[0] ?? ''
  return POSTGRES_IMAGE_TAG[short] ?? ''
}

/** What the API answers after a change to a project: Supabase's short form, `id` is a number. */
const shortProject = (project: SocketProject) => ({
  id: project.id,
  ref: cliRefOf(project.ref),
  name: project.name,
})

function projectName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 256) {
    throw new ManagementError(400, 'name is required: 1 to 256 characters')
  }
  return name.trim()
}

/** Checks a request for a new project, in the shape the Supabase CLI and Terraform send. */
function newProjectRequest(body: Record<string, any> | undefined, all: SocketOrganization[]) {
  const input = body ?? {}
  const name = projectName(input.name)

  const wantedOrganization = input.organization_slug ?? input.organization_id
  const organization = all.find(({ slug }) => slug === wantedOrganization)
  if (!organization) {
    throw new ManagementError(
      400,
      `There is no organization "${wantedOrganization ?? ''}" on this server. It has: ${all.map(({ slug }) => slug).join(', ')}.`
    )
  }

  if (typeof input.db_pass !== 'string') throw new ManagementError(400, 'db_pass is required')
  // Every project runs on this server. A size it does not have is refused, not ignored.
  if (![undefined, null, 'nano'].includes(input.desired_instance_size)) {
    throw new ManagementError(
      400,
      'Projects on Socket share the server and have no instance size. Leave the size out.'
    )
  }
  const region = input.region ?? input.region_selection?.code
  if (region !== undefined && !/^[a-z][a-z0-9-]{1,39}$/.test(String(region))) {
    throw new ManagementError(400, 'region must be a region code such as us-east-1')
  }
  return {
    name,
    organizationSlug: organization.slug,
    dbPassword: input.db_pass as string,
    region: region === undefined ? undefined : String(region),
  }
}

const routes: Route[] = [
  {
    method: 'GET',
    path: '/profile',
    needs: 'projects_read',
    handle: async () => {
      const profile = await getSocketUserProfile()
      return {
        body: {
          gotrue_id: profile.gotrue_id,
          primary_email: profile.primary_email,
          username: profile.username,
        },
      }
    },
  },
  {
    method: 'GET',
    path: '/organizations',
    needs: 'projects_read',
    handle: async ({ grant, organizations }) => {
      const projects = await visibleProjects(grant)
      const visible =
        grant.projectRefs === null
          ? organizations
          : organizations.filter((organization) =>
              projects.some((project) => project.organization_id === organization.id)
            )
      return {
        body: visible.map((organization) => ({
          id: organization.slug,
          slug: organization.slug,
          name: organization.name,
        })),
      }
    },
  },
  {
    method: 'GET',
    path: '/projects',
    needs: 'projects_read',
    handle: async ({ grant, organizations }) => ({
      body: (await visibleProjects(grant)).map((project) => presentProject(project, organizations)),
    }),
  },
  {
    method: 'POST',
    path: '/projects',
    needs: 'projects_write',
    handle: async ({ req, grant, organizations }) => {
      if (grant.projectRefs !== null) {
        throw new ManagementError(
          403,
          'This access token is limited to some projects, so it cannot create another one. Use a token for all projects.'
        )
      }
      const wanted = newProjectRequest(req.body, organizations)
      const project = await createSocketProject(wanted)
      return { status: 201, body: presentProject(project, organizations) }
    },
  },
  {
    method: 'GET',
    path: '/projects/{ref}',
    needs: 'projects_read',
    whilePaused: true,
    handle: async ({ project, organizations }) => {
      // Ask the containers, so that a project that has just started is not shown as starting
      const fresh = await refreshSocketProjectStatus(project.ref).catch(() => null)
      const current = { ...project, status: fresh?.status ?? project.status }
      const paused = current.status === 'INACTIVE' || current.status === 'PAUSING'
      const version = paused ? '' : await databaseVersion().catch(() => '')
      return { body: presentProject(current, organizations, version) }
    },
  },
  {
    method: 'PATCH',
    path: '/projects/{ref}',
    needs: 'projects_write',
    whilePaused: true,
    handle: async ({ req, project }) => {
      const name = projectName(req.body?.name)
      const updated = await updateSocketProject(project.ref, { name })
      return { body: shortProject(updated) }
    },
  },
  {
    method: 'DELETE',
    path: '/projects/{ref}',
    needs: 'projects_write',
    whilePaused: true,
    handle: async ({ project }) => {
      if (project.ref === 'default') {
        throw new ManagementError(
          400,
          'This is the first project of the server. It cannot be deleted.'
        )
      }
      // The containers go now, the data stays for 7 days
      await deleteSocketProject(project.ref)
      return { body: shortProject(project) }
    },
  },
  {
    method: 'GET',
    path: '/projects/{ref}/types/typescript',
    needs: 'database_read',
    handle: async ({ req }) => {
      const asked = typeof req.query.included_schemas === 'string' ? req.query.included_schemas : ''
      const schemas = asked
        .split(',')
        .map((schema) => schema.trim())
        .filter(Boolean)
      if (schemas.some((schema) => !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(schema))) {
        throw new ManagementError(400, 'included_schemas must be schema names separated by commas')
      }
      const answer = await generateTypescriptTypes({
        headers: pgMetaHeaders({}),
        includedSchemas: schemas.length > 0 ? schemas : ['public'],
      })
      if (answer instanceof ResponseError) {
        throw new ManagementError(
          answer.code && answer.code >= 400 ? answer.code : 500,
          answer.message
        )
      }
      // The database tools answer with the file itself, whatever the type says
      const types = typeof answer === 'string' ? answer : answer.types
      if (typeof types !== 'string') throw new ManagementError(502, 'Could not generate types')
      return { body: { types } }
    },
  },
  {
    method: 'POST',
    path: '/projects/{ref}/database/query',
    // A token that may only read still gets an answer: its SQL runs as the read-only role
    needs: 'database_read',
    handle: ({ req, grant, project }) =>
      runQuery(
        req,
        grant.id,
        req.body?.read_only === true || !grantAllows(grant, 'database_write', project.ref)
      ),
  },
  {
    method: 'POST',
    path: '/projects/{ref}/database/query/read-only',
    needs: 'database_read',
    handle: ({ req, grant }) => runQuery(req, grant.id, true),
  },
  {
    method: 'GET',
    path: '/projects/{ref}/database/migrations',
    needs: 'database_read',
    handle: async () => {
      const { data, error } = await listMigrationVersions({})
      if (error) throw error
      return { body: data }
    },
  },
  {
    method: 'POST',
    path: '/projects/{ref}/database/migrations',
    needs: 'database_write',
    handle: async ({ req }) => {
      const { query, name } = req.body ?? {}
      if (typeof query !== 'string' || !query.trim()) {
        throw new ManagementError(400, 'query is required')
      }
      if (name !== undefined && typeof name !== 'string') {
        throw new ManagementError(400, 'name must be text')
      }
      const { error } = await applyAndTrackMigrations({ query, name })
      if (error) throw error
      return { status: 201, body: {} }
    },
  },
  {
    method: 'POST',
    path: '/projects/{ref}/cli/login-role',
    needs: (req) => (req.body?.read_only === true ? 'database_read' : 'database_write'),
    handle: async ({ req, grant }) => ({
      status: 201,
      body: await createLoginRole({ tokenId: grant.id, readOnly: req.body?.read_only === true }),
    }),
  },
  {
    method: 'GET',
    path: '/projects/{ref}/config/database/pooler',
    needs: 'projects_read',
    handle: async ({ project }) => {
      const at = (host: string, port: number, mode: 'session' | 'transaction') => {
        const connection = `postgresql://postgres:[YOUR-PASSWORD]@${host}:${port}/postgres`
        return {
          identifier: cliRefOf(project.ref),
          database_type: 'PRIMARY',
          is_using_scram_auth: true,
          db_user: 'postgres',
          db_host: host,
          db_port: port,
          db_name: 'postgres',
          connection_string: connection,
          connectionString: connection,
          default_pool_size: null,
          max_client_conn: null,
          pool_mode: mode,
        }
      }
      // The CLI falls back to the first address when it cannot reach "db.<project>.<host>",
      // so the database's own public address goes first when there is one.
      const host = publicDatabaseHost(project)
      const pooler = await getPoolerStatus().catch(() => null)
      const open = pooler?.state === 'running' ? pooler.outside : null
      return {
        body: [
          ...(host ? [at(host, 5432, 'session')] : []),
          ...(open && !host ? [at(open.host, open.sessionPort, 'session')] : []),
          ...(open ? [at(open.host, open.transactionPort, 'transaction')] : []),
        ],
      }
    },
  },
  ...settingsRoutes,
  // Socket has no preview branches behind this API. The CLI asks before it connects to the
  // database, and an honest "none" lets it go on.
  {
    method: 'GET',
    path: '/projects/{ref}/branches',
    needs: 'projects_read',
    handle: async () => ({ body: [] }),
  },
  // supabase domains get | create | reverify | activate | delete
  ...(
    [
      ['GET', '', async () => {}],
      [
        'POST',
        '/initialize',
        (ref, req) => addCustomDomain(ref, { hostname: req.body?.custom_hostname }),
      ],
      ['POST', '/reverify', (ref) => recheckCustomDomain(ref)],
      ['POST', '/activate', (ref) => activateCustomDomain(ref)],
      ['DELETE', '', (ref) => removeCustomDomain(ref)],
    ] as [string, string, (ref: string, req: NextApiRequest) => Promise<void>][]
  ).map(
    ([method, path, act]): Route => ({
      method,
      path: `/projects/{ref}/custom-hostname${path}`,
      // Changing where a project answers takes a token with full access
      needs: method === 'GET' ? 'projects_read' : 'api_keys_read',
      handle: async ({ req, project }) => {
        let body: ReturnType<typeof toSupabaseHostname>
        try {
          await act(project.ref, req)
          body = toSupabaseHostname(await getCustomDomainInfo(project.ref))
        } catch (error) {
          if (error instanceof CustomDomainError) {
            throw new ManagementError(error.status, error.message)
          }
          throw error
        }
        if (method === 'DELETE') return { body: {} }
        if (body) return { status: method === 'POST' ? 201 : 200, body }
        throw new ManagementError(404, 'This project has no custom hostname configuration')
      },
    })
  ),
  // Network bans: the addresses turned away at the project's gateway. The CLI retrieves and
  // removes them; an address is added from the dashboard. The CLI field is IPv4, so only the
  // IPv4 bans show here; the dashboard lists IPv6 too.
  {
    method: 'POST',
    path: '/projects/{ref}/network-bans/retrieve',
    needs: 'projects_read',
    handle: async ({ project }) => ({
      status: 201,
      body: { banned_ipv4_addresses: await bannedIpv4(project.ref) },
    }),
  },
  {
    method: 'DELETE',
    path: '/projects/{ref}/network-bans',
    // Lifting a ban changes who can reach the project, so it needs a token that may change
    // settings, not merely read.
    needs: 'settings_write',
    handle: async ({ project, req, grant }) => {
      const addresses = req.body?.ipv4_addresses
      if (!Array.isArray(addresses)) {
        throw new ManagementError(400, 'ipv4_addresses is required: a list of addresses to unban')
      }
      const removed = await removeBans(project.ref, addresses)
      recordAudit({
        actorId: null,
        actorEmail: null,
        action: 'network_ban.removed',
        method: 'DELETE',
        path: `/v1/projects/${project.ref}/network-bans`,
        ip: null,
        detail: { via: 'management_api', token: grant.id, count: removed },
      })
      // Lift it at the gateway now; it is already gone from the store, so a failed push is
      // logged and the next sync catches up.
      await syncGatewayKeys().catch((error) =>
        console.error('Could not update the gateway after unbanning:', error)
      )
      return { status: 200, body: {} }
    },
  },
  ...functionsRoutes,
  ...readRoutes,
]

async function runQuery(req: NextApiRequest, tokenId: number, readOnly: boolean): Promise<Answer> {
  const { query, parameters } = req.body ?? {}
  if (typeof query !== 'string' || !query.trim()) {
    throw new ManagementError(400, 'query is required')
  }
  if (parameters !== undefined && !Array.isArray(parameters)) {
    throw new ManagementError(400, 'parameters must be a list')
  }
  const { data, error } = readOnly
    ? await executeReadOnlySql({ query, parameters, caller: { token: tokenId } })
    : await executeProjectSql({ query, parameters })
  if (error) throw error
  return { status: 201, body: data }
}

function match(pattern: string, segments: string[]): Record<string, string> | null {
  const parts = pattern.split('/').filter(Boolean)
  const params: Record<string, string> = {}
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    if (part === '**') return params
    const segment = segments[index]
    if (segment === undefined) return null
    if (part.startsWith('{')) params[part.slice(1, -1)] = segment
    else if (part !== segment) return null
  }
  return parts.length === segments.length ? params : null
}

export function findRoute(method: string, segments: string[]) {
  const candidates = routes
    .map((route) => ({ route, params: match(route.path, segments) }))
    .filter((candidate): candidate is { route: Route; params: Record<string, string> } =>
      Boolean(candidate.params)
    )
  return {
    found: candidates.find(({ route }) => route.method === method),
    allowed: [...new Set(candidates.map(({ route }) => route.method))],
  }
}

/** Every route with what it needs, for the reference page and the tests. */
export const managementRoutes = routes.map(({ method, path, needs }) => ({
  method,
  path: `/v1${path}`,
  needs: typeof needs === 'function' ? 'database_read or database_write' : needs,
}))

function fail(res: NextApiResponse, status: number, message: string) {
  // The CLI prints `message`; Studio's own pages read `error.message`
  return res.status(status).json({ message, error: { message } })
}

function send(res: NextApiResponse, answer: Answer) {
  if ('raw' in answer) {
    res.setHeader('Content-Type', answer.raw.contentType)
    return res.status(answer.status ?? 200).send(answer.raw.data)
  }
  return res.status(answer.status ?? 200).json(answer.body)
}

export async function handleManagementRequest(
  req: NextApiRequest,
  res: NextApiResponse,
  segments: string[]
) {
  res.setHeader('Cache-Control', 'no-store')

  // Before anything is looked up: without a valid token the answer never depends on
  // whether a route or a project exists
  const grant = await verifyAccessToken(bearerToken(req.headers))
  if (!grant) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="Socket management API"')
    return fail(
      res,
      401,
      'Send an access token as "Authorization: Bearer sbp_...". Create one in the dashboard under Account, Access Tokens.'
    )
  }

  const { found, allowed } = findRoute(req.method ?? 'GET', segments)
  if (!found) {
    if (allowed.length > 0) {
      res.setHeader('Allow', allowed)
      return fail(res, 405, `Method ${req.method} Not Allowed`)
    }
    return fail(
      res,
      501,
      `Socket's management API has no ${req.method} /v1/${segments.join('/')}. See docs/supabase-cli.md for what it offers.`
    )
  }
  const { route, params } = found
  const permission = typeof route.needs === 'function' ? route.needs(req) : route.needs

  try {
    return await runWithDefaultStack(async () => {
      const organizations = await getSocketOrganizations()
      let project: SocketProject | undefined
      if (params.ref !== undefined) {
        project = findByAnyRef(await visibleProjects(grant), params.ref)
        // The same answer for a project that does not exist and one this token may not see
        if (!project) return fail(res, 404, 'Project not found')
      }
      if (!grantAllows(grant, permission, project?.ref)) {
        return fail(
          res,
          403,
          `This access token is not allowed to do that. It needs "${permission}".`
        )
      }

      const context = { req, grant, params, organizations, project: project as SocketProject }
      if (!project) {
        return send(res, await route.handle(context))
      }

      if (project.status === 'INACTIVE' || project.status === 'PAUSING') {
        if (!route.whilePaused) return fail(res, 503, 'This project is paused')
      }
      const stack = await getProjectStack(project.ref)
      return send(res, await runWithProjectStack(stack, () => route.handle(context)))
    })
  } catch (error) {
    const known = error as { name?: string; message?: string; statusCode?: number }
    if (error instanceof ManagementError || error instanceof ReadOnlyAccessError)
      return fail(res, error.status, error.message)
    // Messages written for the person who sent the request
    if (error instanceof SettingsError || error instanceof ProvisionerError) {
      return fail(res, error.status, error.message)
    }
    if (error instanceof AuthConfigError) return fail(res, 400, error.message)
    if (known?.name === 'PgMetaDatabaseError') {
      // What the database said about the caller's own SQL
      return fail(res, 400, known.message ?? 'The database refused the statement')
    }
    console.error('Management API request failed:', error)
    return fail(res, 500, 'The request failed')
  }
}

/** The CLI profile of this install: where the CLI finds the management API. No secrets. */
export function cliProfile(publicUrl: string) {
  const url = new URL(publicUrl)
  const base = url.origin
  return [
    `# Supabase CLI profile for the Socket server at ${url.host}`,
    `# Use it with:  supabase --profile ./socket.yaml <command>`,
    `# or:           export SUPABASE_PROFILE=$PWD/socket.yaml`,
    `name: socket-${url.hostname.replace(/[^a-z0-9.-]/gi, '-')}`,
    `api_url: ${base}`,
    `dashboard_url: ${base}`,
    `project_host: ${url.hostname}`,
    '',
  ].join('\n')
}
