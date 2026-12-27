/**
 * Who may sign in and what they belong to, kept in memory so that every request can be checked
 * without a database query of its own. It is read again after a few seconds and whenever this
 * server changes it. The proxy and the API routes share it.
 */
import { ensureMetadataSchema } from '../metadata'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery } from '../query'
import { invalidateDirectory } from './directory-cache'
import { atLeast, isRole, ROLE, type Role, SERVER_LOGIN_ID, SERVER_ORGANIZATION_ID } from './roles'

export type DirectoryUser = {
  id: string
  email: string
  username: string | null
  firstName: string
  lastName: string
  isServerLogin: boolean
  hasTwoStep: boolean
  /** Sessions that started before this moment are over */
  sessionsValidFromMs: number
}

export type Directory = {
  loadedAt: number
  users: Map<string, DirectoryUser>
  /** user id -> organization id -> role */
  roles: Map<string, Map<number, Role>>
  organizationBySlug: Map<string, number>
  organizationByProject: Map<string, number>
  projectByBranch: Map<string, string>
}

const FRESH_MS = 5_000
/** When the database cannot be asked, what was read last is still used for this long */
const USABLE_MS = 60_000

const shared = globalThis as unknown as {
  __socketDirectory?: Directory
  __socketDirectoryLoading?: Promise<Directory>
  __socketServerLoginTwoStep?: boolean
}

type Row = {
  users: {
    id: string
    email: string
    username: string | null
    first_name: string
    last_name: string
    is_server_login: boolean
    has_two_step: boolean
    sessions_valid_from_ms: number
  }[]
  members: { user_id: string; organization_id: number; role_id: number }[]
  organizations: { id: number; slug: string }[]
  projects: { ref: string; organization_id: number }[]
  branches: { id: string; project_ref: string }[]
}

const QUERY = `
  SELECT json_build_object(
    'users', (SELECT coalesce(json_agg(json_build_object(
        'id', gotrue_id, 'email', email, 'username', username,
        'first_name', first_name, 'last_name', last_name,
        'is_server_login', is_server_login,
        'has_two_step', totp_enabled_at IS NOT NULL,
        'sessions_valid_from_ms', (extract(epoch from sessions_valid_from) * 1000)::bigint
      )), '[]'::json) FROM _socket_metadata.dashboard_users),
    'members', (SELECT coalesce(json_agg(json_build_object(
        'user_id', gotrue_id, 'organization_id', organization_id, 'role_id', role_id
      )), '[]'::json) FROM _socket_metadata.organization_members),
    'organizations', (SELECT coalesce(json_agg(json_build_object('id', id, 'slug', slug)), '[]'::json)
      FROM _socket_metadata.organizations),
    'projects', (SELECT coalesce(json_agg(json_build_object(
        'ref', ref, 'organization_id', organization_id
      )), '[]'::json) FROM _socket_metadata.projects WHERE removed_at IS NULL),
    'branches', (SELECT coalesce(json_agg(json_build_object(
        'id', id::text, 'project_ref', project_ref
      )), '[]'::json) FROM _socket_metadata.branches)
  ) AS directory
`

export function buildDirectory(row: Row, now = Date.now()): Directory {
  const directory: Directory = {
    loadedAt: now,
    users: new Map(),
    roles: new Map(),
    organizationBySlug: new Map(),
    organizationByProject: new Map(),
    projectByBranch: new Map(),
  }
  for (const user of row.users) {
    directory.users.set(user.id, {
      id: user.id,
      email: user.email,
      username: user.username,
      firstName: user.first_name,
      lastName: user.last_name,
      isServerLogin: user.is_server_login,
      hasTwoStep: user.has_two_step,
      sessionsValidFromMs: Number(user.sessions_valid_from_ms) || 0,
    })
  }
  for (const member of row.members) {
    // A row without a login behind it gives nobody anything
    if (!directory.users.has(member.user_id) || !isRole(member.role_id)) continue
    const roles = directory.roles.get(member.user_id) ?? new Map<number, Role>()
    roles.set(member.organization_id, member.role_id)
    directory.roles.set(member.user_id, roles)
  }
  for (const organization of row.organizations) {
    directory.organizationBySlug.set(organization.slug, organization.id)
  }
  // Every install starts with this slug, and it keeps naming the first organization
  directory.organizationBySlug.set('default-org-slug', SERVER_ORGANIZATION_ID)
  if (!directory.organizationBySlug.has('default')) {
    directory.organizationBySlug.set('default', SERVER_ORGANIZATION_ID)
  }
  for (const project of row.projects) {
    directory.organizationByProject.set(project.ref, project.organization_id)
  }
  for (const branch of row.branches) directory.projectByBranch.set(branch.id, branch.project_ref)
  return directory
}

async function load(): Promise<Directory> {
  await ensureMetadataSchema()
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<{ directory: Row }>({ query: QUERY })
  )
  if (error || !data?.[0]) throw error ?? new Error('The list of dashboard members is empty')
  const directory = buildDirectory(data[0].directory)
  const serverLogin = [...directory.users.values()].find((user) => user.isServerLogin)
  shared.__socketServerLoginTwoStep = serverLogin?.hasTwoStep ?? false
  return (shared.__socketDirectory = directory)
}

/**
 * Whether the server's own login had two-step sign-in on when the database was last read by
 * this process, however long ago. Undefined when it was never read. Signing in with that login
 * while the database is away goes by this.
 */
export const lastKnownServerLoginTwoStep = (): boolean | undefined =>
  shared.__socketServerLoginTwoStep

/**
 * The directory, at most a few seconds old. When the database does not answer, what was read
 * in the last minute is used; after that this throws, and callers must refuse the request.
 */
export async function getDirectory(now = Date.now()): Promise<Directory> {
  const current = shared.__socketDirectory
  if (current && now - current.loadedAt < FRESH_MS) return current

  shared.__socketDirectoryLoading ??= load().finally(() => {
    shared.__socketDirectoryLoading = undefined
  })
  try {
    return await shared.__socketDirectoryLoading
  } catch (error) {
    if (current && now - current.loadedAt < USABLE_MS) return current
    throw error
  }
}

export { invalidateDirectory }

/** For tests. */
export function setDirectoryForTests(directory: Directory | undefined): void {
  shared.__socketDirectory = directory
  shared.__socketServerLoginTwoStep = undefined
  shared.__socketDirectoryLoading = undefined
}

/** The person behind a request, with what they belong to. */
export type Caller = {
  id: string
  email: string
  name: string
  isServerLogin: boolean
  roles: Map<number, Role>
}

/** The login from the server's settings, when the database cannot be asked who else there is. */
export const SERVER_LOGIN_CALLER: Caller = {
  id: SERVER_LOGIN_ID,
  email: '',
  name: 'Server login',
  isServerLogin: true,
  roles: new Map(),
}

export function callerOf(directory: Directory, userId: string): Caller | null {
  const user = directory.users.get(userId)
  if (!user) return null
  return {
    id: user.id,
    email: user.email,
    name: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username || user.email,
    isServerLogin: user.isServerLogin,
    roles: directory.roles.get(user.id) ?? new Map(),
  }
}

/** The caller's role in an organization. The server login owns every organization. */
export function roleIn(caller: Caller, organizationId: number | undefined): Role | null {
  if (caller.isServerLogin) return ROLE.OWNER
  if (organizationId === undefined) return null
  return caller.roles.get(organizationId) ?? null
}

/** The strongest role the caller has anywhere. */
export function bestRole(caller: Caller): Role | null {
  if (caller.isServerLogin) return ROLE.OWNER
  let best: Role | null = null
  for (const role of caller.roles.values()) if (best === null || role < best) best = role
  return best
}

export const isServerOwner = (caller: Caller) =>
  atLeast(roleIn(caller, SERVER_ORGANIZATION_ID), ROLE.OWNER)
