// The connection pooler of a project, as the dashboard sees it.
//
// The pooler is PgBouncer in a container of its own, started by the project helper only
// when someone turns it on. This file checks what the dashboard sends, asks the helper,
// and describes the result. Nothing here is remembered in a table: the container is the
// only record, so a restored backup or a redeploy can never open a port that was closed.

import {
  callProvisioner,
  currentStack,
  provisionerConfigured,
  ProvisionerError,
} from './project-stack'

export type PoolerSettings = {
  /** Database connections kept per user, in each mode */
  poolSize: number
  /** Client connections accepted, in each mode */
  maxClients: number
  /** Whether the two ports are opened to addresses outside the server */
  outside: boolean
  transactionPort: number
  sessionPort: number
  /** IPv4 addresses and ranges that may connect from outside */
  allowed: string[]
  /** Extra names or addresses to put in the certificate */
  hosts: string[]
}

export const POOLER_DEFAULTS: PoolerSettings = {
  poolSize: 15,
  maxClients: 200,
  outside: false,
  transactionPort: 6543,
  sessionPort: 6432,
  allowed: [],
  hosts: [],
}

/** Ports inside the stack's own network. They never change. */
export const POOLER_INSIDE_PORTS = { transaction: 6543, session: 5432 }

export type PoolerStatus = {
  /** False when this server cannot run a pooler at all; `reason` says why */
  available: boolean
  reason: string | null
  enabled: boolean
  /** off, running, starting, unhealthy or stopped */
  state: 'off' | 'running' | 'starting' | 'unhealthy' | 'stopped'
  settings: PoolerSettings
  database: string
  /** How other containers on this server reach the pooler */
  inside: { host: string; transactionPort: number; sessionPort: number } | null
  /** How the outside reaches it. Null unless Docker really publishes the ports. */
  outside: { host: string; transactionPort: number; sessionPort: number } | null
}

type HelperStatus = {
  enabled: boolean
  state: string
  health: string | null
  settings: PoolerSettings | null
  published: { transaction: number | null; session: number | null } | null
  host?: string
}

export class PoolerError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

/** Old-style projects are schemas of the default database, so they share its pooler. */
export function poolerRef() {
  const stack = currentStack()
  return stack.kind === 'stack' ? stack.ref : 'default'
}

export function publicHost() {
  try {
    return new URL(process.env.SUPABASE_PUBLIC_URL || '').hostname || 'localhost'
  } catch {
    return 'localhost'
  }
}

function stateOf(helper: HelperStatus): PoolerStatus['state'] {
  if (!helper.enabled) return 'off'
  if (helper.state !== 'running') return helper.state === 'restarting' ? 'starting' : 'stopped'
  if (helper.health === 'starting') return 'starting'
  if (helper.health === 'unhealthy') return 'unhealthy'
  return 'running'
}

export function describePooler(helper: HelperStatus, host = publicHost()): PoolerStatus {
  const settings = { ...POOLER_DEFAULTS, ...(helper.settings ?? {}) }
  const published = helper.published
  const open =
    helper.enabled && !!published && published.transaction !== null && published.session !== null
  return {
    available: true,
    reason: null,
    enabled: helper.enabled,
    state: stateOf(helper),
    // What the page shows as "outside access" is what Docker publishes, not what was asked for
    settings: { ...settings, outside: open },
    database: currentStack().postgresDatabase,
    inside:
      helper.enabled && helper.host
        ? {
            host: helper.host,
            transactionPort: POOLER_INSIDE_PORTS.transaction,
            sessionPort: POOLER_INSIDE_PORTS.session,
          }
        : null,
    outside: open
      ? { host, transactionPort: published!.transaction!, sessionPort: published!.session! }
      : null,
  }
}

function unavailable(reason: string): PoolerStatus {
  return {
    available: false,
    reason,
    enabled: false,
    state: 'off',
    settings: POOLER_DEFAULTS,
    database: currentStack().postgresDatabase,
    inside: null,
    outside: null,
  }
}

const NEEDS_UPDATE =
  'This server has no pooler yet. Update Socket to the current release (Settings, Updates), and it appears here.'

async function ask<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) {
  try {
    return await callProvisioner<T>(method, path, body)
  } catch (error) {
    if (error instanceof ProvisionerError) {
      // A helper from before the pooler answers "Not found" to every pooler address
      if (error.status === 404 && error.message === 'Not found')
        throw new PoolerError(503, NEEDS_UPDATE)
      throw new PoolerError(error.status, error.message)
    }
    throw error
  }
}

export async function getPoolerStatus(): Promise<PoolerStatus> {
  if (!provisionerConfigured()) return unavailable(NEEDS_UPDATE)
  try {
    return describePooler(await ask<HelperStatus>('GET', `/pooler/${poolerRef()}`))
  } catch (error) {
    if (error instanceof PoolerError && error.status === 503) return unavailable(error.message)
    throw error
  }
}

/**
 * Turns the pooler on or replaces it. The helper checks every value again; here the
 * server's own public name is added to the certificate so that `verify-full` works.
 */
export async function savePooler(input: Partial<PoolerSettings>): Promise<PoolerStatus> {
  const hosts = Array.isArray(input.hosts) ? input.hosts.map(String) : []
  const own = publicHost()
  const settings = {
    ...POOLER_DEFAULTS,
    ...input,
    outside: input.outside === true,
    hosts: own === 'localhost' || hosts.includes(own) ? hosts : [own, ...hosts],
  }
  const helper = await ask<HelperStatus>('POST', `/pooler/${poolerRef()}`, {
    settings,
    // On a joined server the helper cannot look the password up at the database container
    ...(currentStack().serverId ? { dbPassword: currentStack().postgresPassword } : {}),
  })
  return describePooler(helper)
}

export async function turnOffPooler(): Promise<PoolerStatus> {
  return describePooler(await ask<HelperStatus>('DELETE', `/pooler/${poolerRef()}`))
}

export async function getPoolerCertificate(): Promise<string> {
  const { certificate } = await ask<{ certificate: string }>(
    'GET',
    `/pooler/${poolerRef()}/certificate`
  )
  return certificate
}
