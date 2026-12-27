/**
 * What a request needs before the dashboard carries it out. `proxy.ts` asks for every request,
 * so a route that is not named here still gets a rule: reading is for members, changing
 * something in a project is for developers, and anything else is for the owners of the server.
 */
import { bestRole, type Caller, type Directory, isServerOwner, roleIn } from './directory'
import { atLeast, ROLE, type Role, roleName, SERVER_ORGANIZATION_ID } from './roles'

export type Need =
  /** Anyone who is signed in */
  | { scope: 'signed-in' }
  /** A role in the first organization, whose owners run the server */
  | { scope: 'server'; min: Role }
  | { scope: 'organization'; slug: string; min: Role }
  | { scope: 'project'; ref: string; min: Role }
  | { scope: 'branch'; id: string; min: Role }
  /** That role in at least one organization. The route checks which one. */
  | { scope: 'anywhere'; min: Role }

const { OWNER, ADMINISTRATOR, DEVELOPER, READ_ONLY } = ROLE

const isRead = (method: string) => ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())

/** Reading these shows keys, passwords or a copy of the data */
const PROJECT_SECRETS =
  /^(api-keys|connection|config|databases|export|backups\/[^/]+|migrate|secrets)(\/|$)/
/** Changing these changes the project itself rather than what is in it */
const PROJECT_SETTINGS =
  /^(pause|restore|config|pooling|settings|api-keys|secrets|compute\/nodes|backups\/[^/]+)(\/|$)/
/** Requests that only read, although they are sent as POST */
const PROJECT_READ_POSTS = /^buckets\/[^/]+\/objects\/(list|sign|sign-multi|download|public-url)$/

function projectNeed(ref: string, family: string, rest: string, method: string): Need {
  const read = isRead(method)

  // The project itself: its name, pausing and deleting it
  if (family === 'projects' && rest === '') {
    return { scope: 'project', ref, min: read ? READ_ONLY : ADMINISTRATOR }
  }
  // Sign-in settings hold mail passwords and the secrets of sign-in providers
  if (family === 'auth' && /^config(\/|$)/.test(rest)) {
    return { scope: 'project', ref, min: read ? DEVELOPER : ADMINISTRATOR }
  }
  if (read) {
    return { scope: 'project', ref, min: PROJECT_SECRETS.test(rest) ? DEVELOPER : READ_ONLY }
  }
  if (family === 'storage' && PROJECT_READ_POSTS.test(rest)) {
    return { scope: 'project', ref, min: READ_ONLY }
  }
  // A short-lived key the dashboard asks for to upload files and the like
  if (rest === 'api-keys/temporary') return { scope: 'project', ref, min: DEVELOPER }
  if (PROJECT_SETTINGS.test(rest)) return { scope: 'project', ref, min: ADMINISTRATOR }
  return { scope: 'project', ref, min: DEVELOPER }
}

function organizationNeed(slug: string, rest: string, method: string): Need {
  const read = isRead(method)

  // The connection details of one of its projects
  const project = /^projects\/([^/]+)\/(.*)$/.exec(rest)
  if (project) return projectNeed(project[1], 'organization', project[2], method)

  if (/^audit(\/|$)/.test(rest)) return { scope: 'organization', slug, min: ADMINISTRATOR }
  // Accepting an invitation is open to whoever holds its link, see PUBLIC_ROUTES
  if (/^members(\/|$)/.test(rest)) {
    // The list of waiting links holds the links themselves, and a link is as good as a login
    if (/^members\/invitations(\/|$)/.test(rest)) {
      return { scope: 'organization', slug, min: ADMINISTRATOR }
    }
    return { scope: 'organization', slug, min: read ? READ_ONLY : ADMINISTRATOR }
  }
  if (read) return { scope: 'organization', slug, min: READ_ONLY }
  // Its name and address, and deleting it
  if (rest === '') return { scope: 'organization', slug, min: OWNER }
  return { scope: 'organization', slug, min: ADMINISTRATOR }
}

/**
 * Whether an address is written the one way the rules below read it. The server also answers
 * other spellings of the same address (`api%2Dkeys`, `//`, `/./`), and a rule that looks for
 * `api-keys` would not see those. They are refused: nothing the dashboard sends looks like that.
 */
export function isPlainPath(pathname: string): boolean {
  if (pathname.includes('//') || pathname.includes('\\')) return false
  if (/(^|\/)\.\.?(\/|$)/.test(pathname)) return false
  // An escaped letter, digit or one of - . _ ~ / \ is never needed, and reads as another address
  for (const [, hex] of pathname.matchAll(/%([0-9a-fA-F]{2})/g)) {
    if (/[A-Za-z0-9\-._~/\\]/.test(String.fromCharCode(parseInt(hex, 16)))) return false
  }
  // A % that starts no escape
  return !/%(?![0-9a-fA-F]{2})/.test(pathname)
}

/** What `method pathname` needs. `pathname` is the address without the query. */
export function needOf(method: string, pathname: string): Need {
  const read = isRead(method)
  const path = pathname.replace(/\/+$/, '') || '/'

  // Pages and their data files show nothing by themselves: what they display comes from the API
  if (!path.startsWith('/api/')) {
    return read ? { scope: 'signed-in' } : { scope: 'server', min: OWNER }
  }

  let match: RegExpExecArray | null

  if (
    (match =
      /^\/api\/platform\/(auth|database|pg-meta|project-api|projects|storage)\/([^/]+)\/?(.*)$/.exec(
        path
      ))
  ) {
    return projectNeed(match[2], match[1], match[3], method)
  }
  if ((match = /^\/api\/platform\/props\/project\/([^/]+)\/?(.*)$/.exec(path))) {
    return { scope: 'project', ref: match[1], min: read ? READ_ONLY : ADMINISTRATOR }
  }
  if ((match = /^\/api\/v1\/projects\/([^/]+)\/?(.*)$/.exec(path))) {
    return projectNeed(match[1], 'v1', match[2], method)
  }
  if ((match = /^\/api\/v1\/branches\/([^/]+)/.exec(path))) {
    return { scope: 'branch', id: match[1], min: read ? READ_ONLY : DEVELOPER }
  }

  if (path === '/api/platform/organizations') {
    // A new organization is a matter for whoever runs the server
    return read ? { scope: 'signed-in' } : { scope: 'server', min: OWNER }
  }
  if ((match = /^\/api\/platform\/organizations\/([^/]+)\/?(.*)$/.exec(path))) {
    return organizationNeed(match[1], match[2], method)
  }
  if ((match = /^\/api\/platform\/props\/org\/([^/]+)/.exec(path))) {
    return { scope: 'organization', slug: match[1], min: read ? READ_ONLY : ADMINISTRATOR }
  }
  if ((match = /^\/api\/platform\/integrations\/([^/]+)$/.exec(path)) && match[1] !== 'github') {
    return { scope: 'organization', slug: match[1], min: read ? READ_ONLY : ADMINISTRATOR }
  }

  if (path === '/api/platform/projects') {
    // The route checks the organization the new project is for
    return read ? { scope: 'signed-in' } : { scope: 'anywhere', min: ADMINISTRATOR }
  }

  // Access tokens open everything on the server (see /mcp), so only its owners handle them
  if (/^\/api\/platform\/profile\/access-tokens(\/|$)/.test(path)) {
    return { scope: 'server', min: OWNER }
  }
  // One's own account
  if (/^\/api\/platform\/profile(\/|$)/.test(path)) return { scope: 'signed-in' }
  if (/^\/api\/self-hosted\/(me|password|two-step)$/.test(path)) return { scope: 'signed-in' }
  if (path === '/api/self-hosted/audit') return { scope: 'signed-in' }
  // Letting an app connect as oneself, and ending such a connection. What the app may then do is
  // checked against the person's role on every use, by the code behind these addresses
  if (/^\/api\/self-hosted\/oauth\/(authorize|connections)$/.test(path))
    return { scope: 'signed-in' }

  // Everyone may see which version runs; installing one is for whoever runs the server
  if (path === '/api/self-hosted/updates') {
    return read ? { scope: 'signed-in' } : { scope: 'server', min: OWNER }
  }
  if (/^\/api\/platform\/(telemetry|signup-survey)(\/|$)/.test(path)) return { scope: 'signed-in' }

  // The SQL and code assistants cost money on the server's AI key, and write nothing themselves
  if (/^\/api\/ai\//.test(path)) return { scope: 'anywhere', min: read ? READ_ONLY : DEVELOPER }

  if (read) return { scope: 'signed-in' }
  return { scope: 'server', min: OWNER }
}

export type Decision =
  | { allowed: true; role: Role | null; organizationId?: number; projectRef?: string }
  | {
      allowed: false
      status: 403 | 404
      message: string
      role: Role | null
      organizationId?: number
      projectRef?: string
    }

const refuse = (
  role: Role | null,
  min: Role,
  where: string,
  ids: { organizationId?: number; projectRef?: string }
): Decision => ({
  allowed: false,
  status: 403,
  role,
  message:
    role === null
      ? `You are not a member of ${where}`
      : `Your role in ${where} is ${roleName(role)}. This needs ${roleName(min)}${min === OWNER ? '' : ' or higher'}.`,
  ...ids,
})

/** Whether the caller may do what the request needs, and as what. */
export function decide(caller: Caller, need: Need, directory: Directory | null): Decision {
  if (need.scope === 'signed-in') return { allowed: true, role: bestRole(caller) }

  if (need.scope === 'server') {
    const role = roleIn(caller, SERVER_ORGANIZATION_ID)
    const ids = { organizationId: SERVER_ORGANIZATION_ID }
    if (need.min === OWNER ? isServerOwner(caller) : atLeast(role, need.min)) {
      return { allowed: true, role, ...ids }
    }
    return refuse(role, need.min, 'the organization that runs this server', ids)
  }

  if (need.scope === 'anywhere') {
    const role = bestRole(caller)
    return atLeast(role, need.min)
      ? { allowed: true, role }
      : refuse(role, need.min, 'any organization', {})
  }

  let projectRef: string | undefined
  let organizationId: number | undefined
  if (need.scope === 'organization') {
    organizationId = directory?.organizationBySlug.get(need.slug)
  } else {
    projectRef = need.scope === 'branch' ? directory?.projectByBranch.get(need.id) : need.ref
    // A branch can also be named by the ID of its project
    if (need.scope === 'branch' && !projectRef && directory?.organizationByProject.has(need.id)) {
      projectRef = need.id
    }
    organizationId = projectRef ? directory?.organizationByProject.get(projectRef) : undefined
  }
  const ids = { organizationId, projectRef }

  if (organizationId === undefined) {
    // Nothing by that name. The server login may ask and get the route's own answer.
    if (caller.isServerLogin) return { allowed: true, role: OWNER, ...ids }
    return { allowed: false, status: 404, message: 'Not found', role: null, ...ids }
  }

  const role = roleIn(caller, organizationId)
  if (atLeast(role, need.min)) return { allowed: true, role, ...ids }
  return refuse(
    role,
    need.min,
    need.scope === 'organization' ? 'this organization' : "this project's organization",
    ids
  )
}
