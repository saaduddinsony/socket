// Sends a project's address and keys to a Vercel project as environment variables.
//
// On hosted Supabase this is a marketplace app: Vercel hands Supabase a token when someone
// installs it. A self-hosted server is no marketplace app, so the person makes an access token
// at Vercel (Account Settings, Tokens; it can be limited to one team) and enters it here. The
// variables have the names Supabase's integration uses, so templates and `@supabase/ssr` find
// them. One is left out on purpose: SUPABASE_JWT_SECRET, which can sign a key for anyone and
// is not needed to use a project. The token is kept outside the database (./secrets.ts).

import crypto from 'node:crypto'

import { legacyKeysEnabled, listApiKeyRows, viewOfRow } from '../api-keys'
import { getPoolerStatus } from '../pooler'
import { cliRefOf } from '../management/cli-ref'
import { SettingsError } from '../project-settings'
import { currentStack } from '../project-stack'
import {
  getIntegrationSecrets,
  setIntegrationSecrets,
  type VercelSecrets,
  type VercelVariable,
} from './secrets'
import { addressProblem } from './address'

const API = 'https://api.vercel.com'

export const VERCEL_TARGETS = ['production', 'preview', 'development'] as const
export type VercelTarget = (typeof VERCEL_TARGETS)[number]

export type Variable = { key: string; value: string; secret: boolean }

/** A question the person has to answer before anything of theirs is overwritten. */
export class VercelConflictError extends SettingsError {
  constructor(public variables: string[]) {
    super(
      `The Vercel project already has ${variables.join(', ')}, set by someone else. Send again and choose to replace ${variables.length === 1 ? 'it' : 'them'}.`,
      409
    )
  }
}

async function vercel<T>(
  saved: Pick<VercelSecrets, 'token' | 'teamId'>,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  { query = {}, body }: { query?: Record<string, string>; body?: unknown } = {}
): Promise<T> {
  const url = new URL(path, API)
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)
  if (saved.teamId) url.searchParams.set('teamId', saved.teamId)

  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${saved.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    throw new SettingsError('This server could not reach Vercel. Check its internet access.', 502)
  }
  const answer = await response.json().catch(() => null)
  if (response.ok) return answer as T

  const reason: string = answer?.error?.message ?? `HTTP ${response.status}`
  if (response.status === 401 || response.status === 403) {
    throw new SettingsError(
      `Vercel refused the access token (${reason}). It may have expired or not cover this team. Connect again with a new one.`
    )
  }
  throw new SettingsError(`Vercel answered: ${reason}`, response.status === 404 ? 404 : 400)
}

// ---------------------------------------------------------------------------
// What is sent
// ---------------------------------------------------------------------------

const PREFIX = /^[A-Z][A-Z0-9_]{0,30}_$/

/** The project's address and keys under the names of Supabase's Vercel integration. */
export async function projectVariables(publicPrefix: string): Promise<Variable[]> {
  const stack = currentStack()
  const variables: Variable[] = []
  const forServer = (key: string, value: string | undefined) => {
    if (value) variables.push({ key, value, secret: true })
  }
  /** Known to every visitor of the app anyway, so also under a name that reaches the browser */
  const forEveryone = (key: string, value: string | undefined) => {
    if (!value) return
    variables.push({ key, value, secret: false })
    if (publicPrefix) variables.push({ key: `${publicPrefix}${key}`, value, secret: false })
  }

  forEveryone('SUPABASE_URL', stack.publicUrl)
  variables.push({ key: 'SUPABASE_PROJECT_REF', value: cliRefOf(stack.ref), secret: false })

  const rows = await listApiKeyRows(stack.ref)
  const newest = (type: 'publishable' | 'secret') => {
    const row = rows.filter((item) => item.type === type).at(-1)
    return (row && viewOfRow(row, true).api_key) || undefined
  }
  // Keys that were turned off would only make the app fail
  const firstKeys = await legacyKeysEnabled(stack.ref)
  if (firstKeys) {
    forEveryone('SUPABASE_ANON_KEY', stack.anonKey)
    forServer('SUPABASE_SERVICE_ROLE_KEY', stack.serviceKey)
  }
  // Newer templates read only these two names. The first keys do the same work under them.
  forEveryone('SUPABASE_PUBLISHABLE_KEY', newest('publishable') ?? (firstKeys ? stack.anonKey : ''))
  forServer('SUPABASE_SECRET_KEY', newest('secret') ?? (firstKeys ? stack.serviceKey : ''))

  // Only when the database can be reached from outside, which someone has to turn on
  const pooler = await getPoolerStatus().catch(() => null)
  if (pooler?.outside && pooler.state === 'running') {
    const { host, transactionPort, sessionPort } = pooler.outside
    const user = 'postgres'
    const password = stack.postgresPassword
    const address = (port: number, more = '') =>
      `postgres://${user}:${encodeURIComponent(password)}@${host}:${port}/${stack.postgresDatabase}?sslmode=require${more}`
    forServer('POSTGRES_URL', address(transactionPort))
    forServer('POSTGRES_PRISMA_URL', address(transactionPort, '&pgbouncer=true'))
    forServer('POSTGRES_URL_NON_POOLING', address(sessionPort))
    forServer('POSTGRES_USER', user)
    forServer('POSTGRES_HOST', host)
    forServer('POSTGRES_POOLER_HOST', host)
    forServer('POSTGRES_PASSWORD', password)
    forServer('POSTGRES_DATABASE', stack.postgresDatabase)
  }
  return variables
}

/** Tells whether the project's keys changed since they were sent. Not reversible to a key. */
export function fingerprintOf(variables: Variable[], salt: string): string {
  const text = [...variables]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(({ key, value }) => `${key}=${value}`)
    .join('\n')
  return crypto.createHmac('sha256', salt).update(text).digest('hex')
}

// ---------------------------------------------------------------------------
// The state for the page. It never holds the token.
// ---------------------------------------------------------------------------

export type VercelState = {
  connected: boolean
  account: string | null
  teamName: string | null
  /** The names that would be sent */
  variables: { key: string; secret: boolean }[]
  /** Why Vercel's servers could not reach this project. Null when they can. */
  problem: string | null
  database: boolean
  link: {
    projectId: string
    projectName: string
    targets: string[]
    publicPrefix: string
    variables: string[]
    sentAt: string
    upToDate: boolean
  } | null
}

export async function getVercelState(ref: string, prefix?: string): Promise<VercelState> {
  const saved = getIntegrationSecrets(ref, 'vercel')
  const link = saved?.link
  const publicPrefix = link?.publicPrefix ?? prefix ?? 'NEXT_PUBLIC_'
  const variables = await projectVariables(publicPrefix)
  return {
    connected: !!saved,
    account: saved?.account ?? null,
    teamName: saved?.teamName ?? null,
    variables: variables.map(({ key, secret }) => ({ key, secret })),
    problem: addressProblem(currentStack().publicUrl, 'An app on Vercel') ?? null,
    database: variables.some(({ key }) => key === 'POSTGRES_URL'),
    link: link
      ? {
          projectId: link.projectId,
          projectName: link.projectName,
          targets: link.targets,
          publicPrefix: link.publicPrefix,
          variables: link.variables.map(({ key }) => key),
          sentAt: link.sentAt,
          upToDate: fingerprintOf(variables, link.projectId) === link.fingerprint,
        }
      : null,
  }
}

// ---------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------

type Team = { id: string; name: string | null; slug: string }

/** The teams a token reaches, for the form. The token is not saved by this. */
export async function listVercelTeams(token: unknown): Promise<Team[]> {
  const { teams } = await vercel<{ teams: Team[] }>(
    { token: checkedToken(token), teamId: null },
    'GET',
    '/v2/teams',
    { query: { limit: '100' } }
  )
  return (teams ?? []).map(({ id, name, slug }) => ({ id, name, slug }))
}

function checkedToken(token: unknown): string {
  const text = typeof token === 'string' ? token.trim() : ''
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(text)) {
    throw new SettingsError('Paste the access token as Vercel showed it.')
  }
  return text
}

export async function connectVercel(
  ref: string,
  input: { token?: unknown; teamId?: unknown }
): Promise<void> {
  const token = checkedToken(input.token)
  const teamId = typeof input.teamId === 'string' && input.teamId ? input.teamId : null
  const teams = await listVercelTeams(token)
  const team = teamId ? teams.find(({ id }) => id === teamId) : undefined
  if (teamId && !team) throw new SettingsError('This access token does not reach that team.')

  // A token limited to a team may not read its owner
  const account = await vercel<{ user: { username?: string; email?: string } }>(
    { token, teamId: null },
    'GET',
    '/v2/user'
  )
    .then(({ user }) => user.username || 'Vercel account')
    .catch(() => 'Vercel account')

  const before = getIntegrationSecrets(ref, 'vercel')
  setIntegrationSecrets(ref, 'vercel', {
    token,
    account,
    teamId,
    teamName: team ? team.name || team.slug : null,
    // A new token for the same team keeps the link
    ...(before?.link && before.teamId === teamId ? { link: before.link } : {}),
  })
}

function connection(ref: string): VercelSecrets {
  const saved = getIntegrationSecrets(ref, 'vercel')
  if (!saved) throw new SettingsError('Connect a Vercel account first.', 409)
  return saved
}

export async function listVercelProjects(ref: string, search?: string) {
  const { projects } = await vercel<{
    projects: { id: string; name: string; framework?: string | null }[]
  }>(connection(ref), 'GET', '/v9/projects', {
    query: { limit: '50', ...(search ? { search: search.slice(0, 100) } : {}) },
  })
  return (projects ?? []).map(({ id, name, framework }) => ({
    id,
    name,
    framework: framework ?? null,
  }))
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

type ExistingVariable = { id: string; key: string; target?: string | string[]; gitBranch?: string }

const envPath = (projectId: string, id?: string) =>
  `/v9/projects/${encodeURIComponent(projectId)}/env${id ? `/${encodeURIComponent(id)}` : ''}`

const targetsOf = (variable: ExistingVariable) =>
  Array.isArray(variable.target) ? variable.target : variable.target ? [variable.target] : []

export async function sendToVercel(
  ref: string,
  input: { projectId?: unknown; targets?: unknown; publicPrefix?: unknown; replace?: unknown }
): Promise<void> {
  const saved = connection(ref)
  const problem = addressProblem(currentStack().publicUrl, 'An app on Vercel')
  if (problem) throw new SettingsError(problem)

  const projectId = typeof input.projectId === 'string' ? input.projectId : saved.link?.projectId
  if (!projectId) throw new SettingsError('Choose a Vercel project.')
  const asked = Array.isArray(input.targets) ? input.targets : saved.link?.targets
  const targets = VERCEL_TARGETS.filter((target) => asked?.includes(target))
  if (targets.length === 0) throw new SettingsError('Choose at least one environment.')
  const publicPrefix =
    typeof input.publicPrefix === 'string'
      ? input.publicPrefix.trim()
      : (saved.link?.publicPrefix ?? 'NEXT_PUBLIC_')
  if (publicPrefix && !PREFIX.test(publicPrefix)) {
    throw new SettingsError(
      'A prefix has capital letters, digits and underscores and ends with an underscore, such as NEXT_PUBLIC_.'
    )
  }

  const project = await vercel<{ id: string; name: string }>(
    saved,
    'GET',
    `/v9/projects/${encodeURIComponent(projectId)}`
  )
  const variables = await projectVariables(publicPrefix)
  const wanted = new Set(variables.map(({ key }) => key))

  const { envs } = await vercel<{ envs: ExistingVariable[] }>(saved, 'GET', envPath(project.id))
  const own = new Set(
    saved.link?.projectId === project.id ? saved.link.variables.map(({ id }) => id) : []
  )
  // A variable for one Git branch only stands beside these and is left alone
  const inTheWay = (envs ?? []).filter(
    (variable) =>
      wanted.has(variable.key) &&
      !variable.gitBranch &&
      targetsOf(variable).some((target) => (targets as string[]).includes(target))
  )
  const foreign = [...new Set(inTheWay.filter(({ id }) => !own.has(id)).map(({ key }) => key))]
  if (foreign.length > 0 && input.replace !== true) throw new VercelConflictError(foreign.sort())

  // One that also covers an environment not chosen now would refuse a second one beside it
  const others = inTheWay.filter((variable) =>
    targetsOf(variable).some((target) => !(targets as string[]).includes(target))
  )
  if (others.some(({ id }) => !own.has(id))) {
    const names = [...new Set(others.filter(({ id }) => !own.has(id)).map(({ key }) => key))]
    throw new SettingsError(
      `${names.sort().join(', ')} at Vercel also cover an environment you did not choose. Choose that environment too, or split the variable at Vercel first.`,
      409
    )
  }

  const { created, failed } = await vercel<{
    created: ExistingVariable | ExistingVariable[]
    failed?: { error?: { message?: string; key?: string; envVarKey?: string } }[]
  }>(saved, 'POST', `/v10/projects/${encodeURIComponent(project.id)}/env`, {
    query: { upsert: 'true' },
    body: variables.map(({ key, value, secret }) => ({
      key,
      value,
      // Vercel shows a secret to nobody again after it is saved
      type: secret ? 'sensitive' : 'plain',
      visibility: secret ? 'secret' : 'config',
      target: targets,
      comment: 'Sent by Socket',
    })),
  })

  const now = (Array.isArray(created) ? created : created ? [created] : []).map(({ id, key }) => ({
    id,
    key,
  }))
  // Sent before under another prefix, or for a key that no longer exists
  const kept = new Set(now.map(({ id }) => id))
  const failures = failed ?? []
  const leftOver =
    failures.length === 0 ? (saved.link?.variables ?? []).filter(({ id }) => !kept.has(id)) : []
  const stale = saved.link ? await removeVariables(saved, saved.link.projectId, leftOver) : []

  setIntegrationSecrets(ref, 'vercel', {
    ...saved,
    link: {
      projectId: project.id,
      projectName: project.name,
      targets: [...targets],
      publicPrefix,
      variables: [...now, ...stale],
      fingerprint: failures.length === 0 ? fingerprintOf(variables, project.id) : '',
      sentAt: new Date().toISOString(),
    },
  })
  if (failures.length > 0) {
    const reason = failures[0].error?.message ?? 'no reason given'
    throw new SettingsError(
      `Vercel saved ${now.length} of ${variables.length} variables. The first problem: ${reason}`,
      502
    )
  }
}

/** Takes variables away again and returns the ones that could not be. */
async function removeVariables(
  saved: VercelSecrets,
  projectId: string,
  variables: VercelVariable[]
): Promise<VercelVariable[]> {
  const left: VercelVariable[] = []
  for (const variable of variables) {
    try {
      await vercel(saved, 'DELETE', envPath(projectId, variable.id))
    } catch (error) {
      // Already gone is what was wanted
      if (!(error instanceof SettingsError && error.status === 404)) left.push(variable)
    }
  }
  return left
}

/** Forgets the token. With `removeFromVercel`, also takes away what Socket sent there. */
export async function disconnectVercel(ref: string, removeFromVercel: boolean): Promise<void> {
  const saved = getIntegrationSecrets(ref, 'vercel')
  if (!saved) return
  if (removeFromVercel && saved.link) {
    const left = await removeVariables(saved, saved.link.projectId, saved.link.variables)
    if (left.length > 0) {
      setIntegrationSecrets(ref, 'vercel', { ...saved, link: { ...saved.link, variables: left } })
      throw new SettingsError(
        `${left.map(({ key }) => key).join(', ')} could not be removed at Vercel. Try again, or disconnect without removing them.`,
        502
      )
    }
  }
  setIntegrationSecrets(ref, 'vercel', undefined)
}
