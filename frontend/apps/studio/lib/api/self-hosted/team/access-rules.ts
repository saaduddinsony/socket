/**
 * What a request needs before the dashboard carries it out. `proxy.ts` asks for every request.
 *
 * Every API route has a line in RULES below. An address without a line is refused to everyone
 * but the owners of the server, and `access-rules.test.ts` fails when a route file has none,
 * so a new route cannot open by being forgotten.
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

/** O, A, D, R: the lowest role that may. `any`: whoever is signed in. */
type Min = 'any' | 'O' | 'A' | 'D' | 'R'
type Scope = 'server' | 'organization' | 'project' | 'branch' | 'anywhere'
/**
 * [scope, address, lowest role to read, lowest role to change].
 *
 * In an address, [ref], [slug] and [branch] name what the rule is about, [x] is any one part
 * and [...] is any number of parts. The first line that fits counts. `POST` in front of an
 * address is a line for that method only, for requests that only read although they are POST.
 *
 * Reading is for everyone in the organization only where the answer holds no keys, no
 * passwords and no rows, users or files of the project: a read-only member cannot run SQL, so
 * no other address may hand out the same data.
 */
type Rule = readonly [Scope, string, Min, Min]

export const RULES: readonly Rule[] = [
  // --- The server -----------------------------------------------------------------------
  ['server', '/api/self-hosted/updates', 'any', 'O'],
  ['server', '/api/self-hosted/servers', 'O', 'O'],
  ['server', '/api/self-hosted/servers/[...]', 'O', 'O'],
  ['server', '/api/self-hosted/company-sign-in', 'O', 'O'],
  ['server', '/api/self-hosted/company-sign-in/test', 'O', 'O'],
  ['server', '/api/self-hosted/server-location', 'any', 'O'],
  ['server', '/api/platform/infrastructure/server-resources', 'any', 'O'],
  // The problems of the whole server, and where alerts about them go
  ['server', '/api/platform/issues', 'R', 'O'],
  ['server', '/api/platform/issues/alerts', 'O', 'O'],
  ['server', '/api/platform/issues/alerts/test', 'O', 'O'],
  // Access tokens open everything on the server (see /mcp), so only its owners handle them.
  // The same goes for apps that connect with "Sign in with Socket": they act with full rights.
  ['server', '/api/platform/profile/access-tokens', 'O', 'O'],
  ['server', '/api/platform/profile/access-tokens/[...]', 'O', 'O'],
  ['server', '/api/self-hosted/oauth/authorize', 'O', 'O'],
  ['server', '/api/self-hosted/oauth/connections', 'O', 'O'],

  // --- One's own account ----------------------------------------------------------------
  ['server', '/api/platform/profile', 'any', 'any'],
  ['server', '/api/platform/profile/audit', 'any', 'O'],
  ['server', '/api/platform/profile/identities', 'any', 'O'],
  ['server', '/api/platform/profile/permissions', 'any', 'O'],
  ['server', '/api/platform/notifications', 'any', 'any'],
  ['server', '/api/self-hosted/me', 'any', 'any'],
  ['server', '/api/self-hosted/password', 'any', 'any'],
  ['server', '/api/self-hosted/two-step', 'any', 'any'],

  // --- Small helpers of the pages. They answer the same for everyone and change nothing ----
  ['server', '/api/platform/telemetry/event', 'any', 'any'],
  ['server', '/api/platform/signup-survey/me', 'any', 'any'],
  ['server', '/api/check-cname', 'any', 'O'],
  ['server', '/api/cli-release-version', 'any', 'O'],
  ['server', '/api/connect', 'any', 'O'],
  ['server', '/api/content/graphql', 'any', 'any'],
  ['server', '/api/get-deployment-commit', 'any', 'O'],
  ['server', '/api/get-ip-address', 'any', 'O'],
  ['server', '/api/status-override', 'any', 'O'],
  ['server', '/api/generate-attachment-url', 'O', 'O'],

  // The SQL and code assistants cost money on the server's AI key, and write nothing themselves
  ['anywhere', '/api/ai/sql/check-api-key', 'R', 'D'],
  ['anywhere', '/api/ai/[...]', 'D', 'D'],

  // --- Organizations --------------------------------------------------------------------
  // The route lists only the organizations of whoever asks. Making one is for the owners.
  ['server', '/api/platform/organizations', 'any', 'O'],
  // Its name and address, and deleting it
  ['organization', '/api/platform/organizations/[slug]', 'R', 'O'],
  ['organization', '/api/platform/organizations/[slug]/audit', 'A', 'A'],
  // The list of waiting links holds the links themselves, and a link is as good as a login.
  // Accepting an invitation is open to whoever holds its link, see PUBLIC_ROUTES.
  ['organization', '/api/platform/organizations/[slug]/members/invitations', 'A', 'A'],
  // Webhooks hold the secret that their messages are signed with
  ['organization', '/api/platform/organizations/[slug]/webhooks', 'A', 'A'],
  ['organization', '/api/platform/organizations/[slug]/webhooks/[...]', 'A', 'A'],
  ['organization', '/api/platform/organizations/[slug]/members/invitations/[x]', 'A', 'A'],
  ['organization', '/api/platform/organizations/[slug]/members', 'R', 'A'],
  ['organization', '/api/platform/organizations/[slug]/members/[...]', 'R', 'A'],
  // What a member who lost rights left behind, and revoking it: reading names tokens and apps, and
  // a revoke ends access, so both are for administrators.
  ['organization', '/api/platform/organizations/[slug]/departing-access/[...]', 'A', 'A'],
  ['organization', '/api/platform/organizations/[slug]/roles', 'R', 'A'],
  ['organization', '/api/platform/organizations/[slug]/billing/[...]', 'R', 'O'],
  ['organization', '/api/platform/organizations/[slug]/projects', 'R', 'A'],
  ['organization', '/api/platform/organizations/[slug]/projects/creation-eligibility', 'R', 'A'],
  ['project', '/api/platform/organizations/[x]/projects/[ref]/connection', 'D', 'A'],
  ['organization', '/api/platform/props/org/[slug]', 'R', 'A'],
  ['server', '/api/platform/integrations/github/[...]', 'any', 'O'],
  ['organization', '/api/platform/integrations/[slug]', 'R', 'A'],

  // --- Projects -------------------------------------------------------------------------
  // The route checks the organization the new project is for, and lists only what one may see
  ['anywhere', 'POST /api/platform/projects', 'A', 'A'],
  ['server', '/api/platform/projects', 'any', 'O'],
  ['project', '/api/platform/projects/[ref]', 'R', 'A'],
  ['project', '/api/platform/props/project/[ref]', 'R', 'A'],
  ['project', '/api/platform/props/project/[ref]/api', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/status', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/pause', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/restore', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/services', 'R', 'A'],
  // Whether agents may run programs on this server
  ['project', '/api/platform/projects/[ref]/code-runner', 'R', 'A'],
  // The routes also check the organization the copy or the project goes to
  ['project', '/api/platform/projects/[ref]/copy', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/transfer', 'O', 'O'],
  ['project', '/api/platform/projects/[ref]/transfer/preview', 'O', 'O'],
  ['project', '/api/platform/projects/[ref]/custom-domain', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/custom-domain/[...]', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/webhooks', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/webhooks/[...]', 'A', 'A'],
  // They hold the login of another service, and Vercel is sent the project's keys
  ['project', '/api/platform/projects/[ref]/integrations/stripe', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/integrations/vercel', 'A', 'A'],
  // Holds a Cloudflare API token, and clearing the cache acts on another service's account
  ['project', '/api/platform/projects/[ref]/integrations/cloudflare', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/network-bans', 'A', 'A'],
  // A notebook runs SQL and keeps the rows it found
  ['project', '/api/platform/projects/[ref]/notebooks', 'D', 'D'],
  ['project', '/api/platform/projects/[ref]/notebooks/[...]', 'D', 'D'],
  // A pipeline sends tables to another server, and holds the login for it
  ['project', '/api/platform/projects/[ref]/pipelines', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/pipelines/[...]', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/settings', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/billing/addons', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/connection', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/databases', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/signing-keys', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/signing-keys/newest', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/config', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/config/[...]', 'D', 'A'],
  // A short-lived key the dashboard asks for to upload files and the like
  ['project', '/api/platform/projects/[ref]/api-keys/temporary', 'D', 'D'],
  // Runs a query with the service key
  ['project', '/api/platform/projects/[ref]/api/graphql', 'D', 'D'],
  ['project', '/api/platform/projects/[ref]/api/rest', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/run-lints', 'R', 'D'],
  ['project', '/api/platform/projects/[ref]/infra-monitoring', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/daily-stats', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/metrics', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/metrics/[...]', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/content', 'R', 'D'],
  // Saved queries that no project is known for: they can be from any project of the server
  ['server', '/api/platform/projects/[ref]/content/unassigned', 'O', 'O'],
  ['project', '/api/platform/projects/[ref]/content/[...]', 'R', 'D'],
  // Logs hold email addresses, IP addresses and pieces of data
  // Another major version of Postgres: the project is offline meanwhile
  ['project', '/api/platform/projects/[ref]/postgres', 'R', 'O'],
  // Read copies: a copy costs memory and disk, and goes to a server of the owners
  ['project', '/api/platform/projects/[ref]/copies', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/copies/[x]', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/logs', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/logs/chart', 'R', 'A'],
  ['project', '/api/platform/projects/[ref]/logs/destinations', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/logs/destinations/[...]', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/analytics/endpoints/[x]', 'D', 'D'],
  ['project', '/api/platform/projects/[ref]/analytics/log-drains', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/analytics/log-drains/[x]', 'A', 'A'],
  // Which repository's SQL may run, and saying yes to a pull request's SQL
  ['project', '/api/platform/projects/[ref]/branches/github', 'D', 'A'],
  ['project', '/api/platform/projects/[ref]/branches/github/approve', 'A', 'A'],
  ['project', '/api/platform/projects/[ref]/branches/github/sync', 'D', 'D'],
  ['project', '/api/platform/projects/[ref]/branches/merges', 'D', 'A'],
  // Merging changes the project the branch came from
  ['project', '/api/platform/projects/[ref]/branches/[x]/merge', 'D', 'A'],

  // --- A project's database -------------------------------------------------------------
  ['project', '/api/platform/database/[ref]/observability-stats', 'R', 'A'],
  // Whoever runs SQL can stop queries with it too
  ['project', '/api/platform/database/[ref]/stop-session', 'D', 'D'],
  ['project', '/api/platform/database/[ref]/pooling', 'R', 'A'],
  ['project', '/api/platform/database/[ref]/pooling/certificate', 'D', 'A'],
  ['project', '/api/platform/database/[ref]/export', 'D', 'A'],
  ['project', '/api/platform/database/[ref]/import', 'A', 'A'],
  ['project', '/api/platform/database/[ref]/migrate', 'A', 'A'],
  // The list, and "Back up now". Copies off the server, restoring, and downloading everything
  // a project holds are for administrators.
  ['project', '/api/platform/database/[ref]/backups', 'R', 'D'],
  ['project', '/api/platform/database/[ref]/backups/[...]', 'A', 'A'],
  // Runs SQL. The other addresses describe tables, columns, policies and the like.
  ['project', '/api/platform/pg-meta/[ref]/query', 'D', 'D'],
  ['project', '/api/platform/pg-meta/[ref]/[x]', 'R', 'D'],

  // --- A project's users ----------------------------------------------------------------
  // Sign-in settings hold mail passwords and the secrets of sign-in providers
  ['project', '/api/platform/auth/[ref]/config', 'D', 'A'],
  ['project', '/api/platform/auth/[ref]/config/[...]', 'D', 'A'],
  ['project', '/api/platform/auth/[ref]/sso-providers', 'D', 'A'],
  ['project', '/api/platform/auth/[ref]/sso-providers/[x]', 'D', 'A'],
  ['project', '/api/platform/auth/[ref]/templates/[x]', 'R', 'A'],
  ['project', '/api/platform/auth/[ref]/version', 'R', 'A'],
  // Holds email addresses and IP addresses, as the list of users does
  ['project', '/api/platform/auth/[ref]/audit-log', 'D', 'D'],
  ['project', '/api/platform/auth/[ref]/users', 'D', 'D'],
  ['project', '/api/platform/auth/[ref]/users/[...]', 'D', 'D'],
  ['project', '/api/platform/auth/[ref]/invite', 'D', 'D'],
  ['project', '/api/platform/auth/[ref]/magiclink', 'D', 'D'],
  ['project', '/api/platform/auth/[ref]/otp', 'D', 'D'],
  ['project', '/api/platform/auth/[ref]/recover', 'D', 'D'],

  // --- A project's files ----------------------------------------------------------------
  ['project', '/api/platform/storage/[ref]/buckets', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/bucket-types', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/buckets/[x]', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/buckets/[x]/empty', 'D', 'D'],
  ['project', '/api/platform/storage/[ref]/analytics-buckets', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/analytics-buckets/[...]', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/vector-buckets', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/vector-buckets/[...]', 'R', 'D'],
  // Rules that delete old files by themselves, and earlier versions of files
  ['project', '/api/platform/storage/[ref]/buckets/[x]/clean-up', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/buckets/[x]/clean-up/preview', 'D', 'D'],
  ['project', '/api/platform/storage/[ref]/buckets/[x]/versions', 'R', 'D'],
  ['project', '/api/platform/storage/[ref]/buckets/[x]/objects/versions/[...]', 'D', 'D'],
  // Names of files are shown to everyone in the organization, the files themselves are not
  ['project', 'POST /api/platform/storage/[ref]/buckets/[x]/objects/list', 'R', 'R'],
  ['project', 'POST /api/platform/storage/[ref]/buckets/[x]/objects/public-url', 'R', 'R'],
  ['project', '/api/platform/storage/[ref]/buckets/[x]/objects', 'D', 'D'],
  ['project', '/api/platform/storage/[ref]/buckets/[x]/objects/[x]', 'D', 'D'],
  // Keys that open every file of the project
  ['project', '/api/platform/storage/[ref]/credentials', 'D', 'A'],
  ['project', '/api/platform/storage/[ref]/credentials/[x]', 'D', 'A'],

  // --- Functions ------------------------------------------------------------------------
  ['project', '/api/platform/functions/[ref]/status', 'R', 'D'],
  ['project', '/api/platform/functions/[ref]/stats', 'R', 'D'],
  ['project', '/api/platform/functions/[ref]/items', 'D', 'D'],
  ['project', '/api/platform/functions/[ref]/items/[...]', 'D', 'D'],
  ['project', '/api/platform/functions/[ref]/secrets', 'D', 'D'],

  // --- AI: sources, knowledge bases, agents, workflows, and the Copilot, which runs SQL ----
  // Which model Project Copilot uses, and whether rows may go to the provider of that model
  ['project', '/api/platform/project-api/[ref]/project-copilot/settings', 'D', 'A'],
  ['project', '/api/platform/project-api/[ref]/project-copilot/columns', 'D', 'A'],
  ['project', '/api/platform/project-api/[ref]/[...]', 'D', 'D'],

  // --- The older addresses --------------------------------------------------------------
  ['project', '/api/v1/projects/[ref]/api-keys', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/api-keys/legacy', 'R', 'A'],
  ['project', '/api/v1/projects/[ref]/api-keys/[x]', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/branches', 'R', 'D'],
  ['project', '/api/v1/projects/[ref]/branches/[x]/domain', 'D', 'A'],
  ['branch', '/api/v1/branches/[branch]', 'R', 'D'],
  ['branch', '/api/v1/branches/[branch]/diff', 'D', 'D'],
  // Servers that join a project, and the token they join with
  ['project', '/api/v1/projects/[ref]/compute/[...]', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/config/auth/third-party-auth', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/config/auth/third-party-auth/[x]', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/database/migrations', 'D', 'D'],
  ['project', '/api/v1/projects/[ref]/types/typescript', 'R', 'D'],
  // Both hold the login of another service
  ['project', '/api/v1/projects/[ref]/database/mysql-connectors', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/database/mysql-connectors/[...]', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/storage/gateways', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/storage/gateways/test', 'A', 'A'],
  ['project', '/api/v1/projects/[ref]/storage/gateways/[x]', 'D', 'A'],
  ['project', '/api/v1/projects/[ref]/storage/gateways/[x]/[...]', 'D', 'D'],
]

const compiled = RULES.map(([scope, address, readMin, writeMin]) => {
  const [, method, path] = /^(?:([A-Z]+) )?(.*)$/.exec(address)!
  const source = path
    .split('/')
    .map((part) => {
      if (part === '[...]') return '.+'
      if (part === '[x]') return '[^/]+'
      if (/^\[(ref|slug|branch)\]$/.test(part)) return '([^/]+)'
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  return { scope, method, pattern: new RegExp(`^${source}$`), readMin, writeMin }
})

const ROLES: Record<Exclude<Min, 'any'>, Role> = {
  O: OWNER,
  A: ADMINISTRATOR,
  D: DEVELOPER,
  R: READ_ONLY,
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

/** The need of an address that has a line in RULES, or null. */
export function ruleFor(method: string, pathname: string): Need | null {
  const path = pathname.replace(/\/+$/, '') || '/'
  for (const rule of compiled) {
    if (rule.method && rule.method !== method.toUpperCase()) continue
    const match = rule.pattern.exec(path)
    if (!match) continue
    const wanted = isRead(method) ? rule.readMin : rule.writeMin
    if (wanted === 'any') return { scope: 'signed-in' }
    const min = ROLES[wanted]
    switch (rule.scope) {
      case 'server':
        return { scope: 'server', min }
      case 'anywhere':
        return { scope: 'anywhere', min }
      case 'organization':
        return { scope: 'organization', slug: match[1], min }
      case 'project':
        return { scope: 'project', ref: match[1], min }
      case 'branch':
        return { scope: 'branch', id: match[1], min }
    }
  }
  return null
}

/** What `method pathname` needs. `pathname` is the address without the query. */
export function needOf(method: string, pathname: string): Need {
  // Pages and their data files show nothing by themselves: what they display comes from the API
  if (!pathname.startsWith('/api/') && pathname !== '/api') {
    return isRead(method) ? { scope: 'signed-in' } : { scope: 'server', min: OWNER }
  }
  return ruleFor(method, pathname) ?? { scope: 'server', min: OWNER }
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

/**
 * The role someone has for a project. The first project, and projects of the oldest kind, live
 * in the database that also holds Socket's own tables: logins, invitations, the keys of every
 * project. Whoever can run SQL there, or holds a key that can, reaches all of it. So on such a
 * project a developer reads along like a read-only member, and only administrators of the
 * organization that runs the server have the rest.
 */
export function projectRoleOf(
  caller: Caller,
  organizationId: number,
  projectRef: string | undefined,
  directory: Directory | null
): Role | null {
  const role = roleIn(caller, organizationId)
  if (role === null || !projectRef || !directory?.sharesServerDatabase.has(projectRef)) return role
  return atLeast(roleIn(caller, SERVER_ORGANIZATION_ID), ADMINISTRATOR) ? role : READ_ONLY
}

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

  const role = projectRoleOf(caller, organizationId, projectRef, directory)
  if (atLeast(role, need.min)) return { allowed: true, role, ...ids }
  if (projectRef && role !== roleIn(caller, organizationId)) {
    return {
      allowed: false,
      status: 403,
      role,
      message:
        'This project shares its database with Socket itself, so changing it and reading its data and keys needs Administrator in the organization that runs this server. Projects with their own database are open to developers.',
      ...ids,
    }
  }
  return refuse(
    role,
    need.min,
    need.scope === 'organization' ? 'this organization' : "this project's organization",
    ids
  )
}

/** What asks a language model with the key that the server was given. Looking is free. */
const ASKS_A_MODEL = [
  /^\/api\/ai\/(?!sql\/check-api-key$)/,
  /^\/api\/platform\/projects\/[^/]+\/notebooks\/ask$/,
  /^\/api\/platform\/project-api\/[^/]+\/project-copilot\/sessions\/[^/]+\/chat$/,
]

/**
 * With SOCKET_ASSISTANT=server the assistants are for the organization that runs this server,
 * whose key pays for them. Answers what to tell everybody else, or null.
 */
export function assistantRefusal(
  caller: Caller,
  pathname: string,
  setting = process.env.SOCKET_ASSISTANT
): string | null {
  if (setting?.trim().toLowerCase() !== 'server' || !ASKS_A_MODEL.some((route) => route.test(pathname))) return null
  return roleIn(caller, SERVER_ORGANIZATION_ID) === null
    ? 'The AI assistant is only there for the team that runs this server.'
    : null
}
