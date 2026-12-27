// A project's own domain, from typing it in to using it everywhere.
//
// Adding a domain changes nothing for the apps of a project: its old address keeps working
// all the time. Socket first waits until the name leads here, then answers for it, then waits
// until HTTPS works. Only then can someone make it the address of the project, which is what
// the dashboard shows, and what emails and sign-ins with other services use.
//
// The scheduler goes over all domains once a minute (`syncCustomDomains`), so a page that is
// closed holds nothing up, and a server that was restarted answers for them again.

import net from 'node:net'

import { gatewayKeysByProject } from '../api-keys'
import { getSocketProjectByRef, openAnonKey, projectAliases, type SocketProject } from '../metadata'
import { emitPlatformEvent } from '../platform-webhooks/deliver'
import { projectData } from '../platform-webhooks/events'
import { refreshAuthEnvFile } from '../auth-config'
import {
  callProvisioner,
  defaultStack,
  hasOwnStack,
  provisionerConfigured,
  runWithProjectStack,
  type ProjectStack,
} from '../project-stack'
import { writeAuthAddress } from './auth-address'
import { checkDns, checkHttps, projectProbe, serverHost, tokenProbe, wantedRecord } from './check'
import {
  CustomDomainError,
  getDomain,
  insertDomain,
  listDomains,
  markActive,
  removeDomainOf,
  saveCheck,
  setProxied,
  type DomainRow,
  type DomainState,
  type DomainWithProject,
} from './store'

export { CustomDomainError } from './store'

/** How the project helper can answer for a domain on this server, see provisioner/domains.mjs */
type ServerAnswer = {
  mode: 'caddy' | 'traefik' | 'manual'
  reason: string | null
  conflicts: { host: string; by: string }[]
  served: string[]
  reachableAt: string | null
}

export type CustomDomain = {
  hostname: string
  state: DomainState
  detail: string | null
  proxied: boolean
  created_at: string
  checked_at: string | null
}

export type CustomDomainInfo = {
  domain: CustomDomain | null
  /** The record to add at the domain's DNS provider. Null: this server has no public address. */
  record: { type: 'A' | 'AAAA' | 'CNAME'; value: string } | null
  /** 'manual': the person has to send the domain to Socket in their own proxy */
  mode: ServerAnswer['mode'] | 'unavailable'
  reason: string | null
  /** For the manual way: where to send requests, and what to put in front of their path */
  forward: { path: string }
}

/** What someone typed, as a name: without https://, a path, capitals or accents. */
export function normalizeHostname(value: unknown): string {
  const text = String(value ?? '').trim()
  const invalid = () =>
    new CustomDomainError('Enter a domain name like api.example.com, without a path or a port.')
  if (!text || text.length > 300) throw invalid()
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    throw invalid()
  }
  if (url.port || url.username || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw invalid()
  }
  const host = url.hostname.toLowerCase()
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) {
    throw new CustomDomainError('Enter a domain name. A certificate cannot be made for a number.')
  }
  if (
    host.length > 253 ||
    !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/.test(host)
  ) {
    throw invalid()
  }
  if (host === serverHost()) {
    throw new CustomDomainError(
      'This is the address of the dashboard. Use another name for the project, like api.example.com.'
    )
  }
  return host
}

const present = (row: DomainRow): CustomDomain => ({
  hostname: row.hostname,
  state: row.state,
  detail: row.detail,
  proxied: row.proxied,
  created_at: new Date(row.created_at).toISOString(),
  checked_at: row.checked_at ? new Date(row.checked_at).toISOString() : null,
})

/** A project with a database of its own, or the first one. Branches of the old kind have neither. */
async function projectOf(ref: string): Promise<SocketProject> {
  const project = await getSocketProjectByRef(ref)
  if (!project) throw new CustomDomainError('Project not found', 404)
  if (ref !== 'default' && !hasOwnStack(project)) {
    throw new CustomDomainError(
      'This project is a schema in the database of the default project and has no API of its own, so it cannot have a domain.'
    )
  }
  return project
}

export async function getCustomDomainInfo(ref: string): Promise<CustomDomainInfo> {
  const project = await projectOf(ref)
  const [domain, record, server] = await Promise.all([
    getDomain(ref),
    wantedRecord(),
    provisionerConfigured()
      ? callProvisioner<Pick<ServerAnswer, 'mode' | 'reason'>>('GET', '/domains').catch(
          (error: Error) => ({ mode: 'unavailable' as const, reason: error.message })
        )
      : {
          mode: 'unavailable' as const,
          reason:
            'Custom domains need the provisioner service from the current docker-compose.yml.',
        },
  ])
  return {
    domain: domain && present(domain),
    record,
    mode: server.mode,
    reason: server.reason,
    forward: { path: ref === 'default' ? '' : `/projects/${project.ref}` },
  }
}

export async function addCustomDomain(
  ref: string,
  input: { hostname?: unknown; proxied?: unknown }
) {
  await projectOf(ref)
  if (!provisionerConfigured()) {
    throw new CustomDomainError(
      'Custom domains need the provisioner service from the current docker-compose.yml.',
      503
    )
  }
  await insertDomain(ref, normalizeHostname(input.hostname), input.proxied === true)
  await syncForAWhile()
}

/**
 * The first domain of a server downloads a program, and a certificate takes its time. The
 * page gets its answer after some seconds and asks again; the round goes on by itself.
 */
async function syncForAWhile() {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    // What went wrong is written down with the domain
    syncCustomDomains().catch((error) => console.error('Could not check the domains:', error)),
    new Promise((resolve) => {
      timer = setTimeout(resolve, 12_000)
    }),
  ])
  clearTimeout(timer)
}

/** Checks now instead of within a minute. Can say that the name leads to a proxy first. */
export async function recheckCustomDomain(ref: string, input: { proxied?: unknown } = {}) {
  if (!(await getDomain(ref))) throw new CustomDomainError('This project has no domain', 404)
  if (typeof input.proxied === 'boolean') await setProxied(ref, input.proxied)
  await syncForAWhile()
}

export async function activateCustomDomain(ref: string) {
  const project = await projectOf(ref)
  const domain = await getDomain(ref)
  if (!domain) throw new CustomDomainError('This project has no domain', 404)
  if (domain.state === 'active') return
  if (!(await markActive(ref))) {
    throw new CustomDomainError(
      `${domain.hostname} does not work yet, so it cannot be the address of the project. ${domain.detail ?? ''}`.trim(),
      409
    )
  }
  await writeAuthAddress(ref, domain.hostname)
  await emitDomainEvent(project, domain.hostname)
}

export async function removeCustomDomain(ref: string) {
  const project = await projectOf(ref)
  const hostname = await removeDomainOf(ref)
  if (!hostname) throw new CustomDomainError('This project has no domain', 404)
  await writeAuthAddress(ref, null)
  await emitDomainEvent(project, null)
  await syncForAWhile()
}

const emitDomainEvent = (project: SocketProject, hostname: string | null) =>
  emitPlatformEvent({
    type: 'project.updated',
    projectRef: project.ref,
    organizationIds: [project.organization_id],
    data: { project: projectData(project), custom_domain: hostname },
  })

// ---------------------------------------------------------------------------
// The round over all domains
// ---------------------------------------------------------------------------

const shared = globalThis as unknown as {
  __socketDomainSync?: { run: Promise<void> | null; hadDomains: boolean; authWritten: boolean }
}
const sync = (shared.__socketDomainSync ??= { run: null, hadDomains: true, authWritten: false })

/** One round at a time. A call during a round waits for it and starts another. */
export async function syncCustomDomains(): Promise<void> {
  while (sync.run) await sync.run.catch(() => {})
  sync.run = round().finally(() => {
    sync.run = null
  })
  return sync.run
}

async function round(): Promise<void> {
  if (!provisionerConfigured()) return
  const rows = await listDomains()
  if (rows.length === 0 && !sync.hadDomains) return

  // Names first. A name that leads here once stays with its project until it is removed:
  // a DNS server that has a bad minute must not take an app down.
  const problems = new Map<string, string>()
  await Promise.all(
    rows.map(async (row) => {
      if (row.served_since || row.proxied) return
      const { ok, problem } = await checkDns(row.hostname)
      if (!ok) problems.set(row.hostname, problem ?? 'It does not lead to this server yet.')
    })
  )
  const wanted = rows.filter((row) => !problems.has(row.hostname))

  let server: ServerAnswer
  try {
    server = await callProvisioner<ServerAnswer>('POST', '/domains', {
      domains: wanted.map((row) => ({
        host: row.hostname,
        ref: row.project_ref,
        token: row.token,
        aliases: projectAliases({ ...row, ref: row.project_ref }),
      })),
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'The server could not be set up for it.'
    await Promise.all(
      rows.map((row) => {
        const dnsProblem = problems.get(row.hostname)
        return saveCheck(row.hostname, {
          state: dnsProblem ? 'dns' : 'certificate',
          detail: dnsProblem ?? detail,
          served: false,
        })
      })
    )
    throw error
  }
  sync.hadDomains = rows.length > 0

  const publicKeys =
    server.mode === 'manual' && wanted.length > 0 ? await publicKeysOf(wanted) : null
  await Promise.all(
    rows.map(async (row) => {
      const result = await judge(row, problems.get(row.hostname), server, publicKeys)
      await saveCheck(row.hostname, result)
      if (row.state === 'active') await writeAuthAddress(row.project_ref, row.hostname)
    })
  )
}

/** Where a domain stands after its name was checked and the server was told about it. */
async function judge(
  row: DomainWithProject,
  dnsProblem: string | undefined,
  server: ServerAnswer,
  publicKeys: Map<string, string | null> | null
): Promise<{ state: DomainState; detail: string | null; served: boolean }> {
  if (dnsProblem) return { state: 'dns', detail: dnsProblem, served: false }

  const conflict = server.conflicts.find((entry) => entry.host === row.hostname)
  if (conflict) {
    return {
      state: 'dns',
      detail: `${conflict.by} on this server already answers for ${row.hostname}. Take the name away from it, or choose another one.`,
      served: false,
    }
  }

  if (server.mode === 'manual') {
    if (row.status === 'INACTIVE') {
      return { state: 'proxy', detail: 'Resume the project to check its domain.', served: false }
    }
    const key = publicKeys?.get(row.project_ref)
    if (!key) {
      return {
        state: 'proxy',
        detail: 'The project has no publishable key to check its domain with. Create one first.',
        served: false,
      }
    }
    const problem = await checkHttps(row.hostname, projectProbe(key), null)
    return problem
      ? { state: 'proxy', detail: problem, served: false }
      : { state: 'ready', detail: null, served: false }
  }

  const problem = await checkHttps(row.hostname, tokenProbe(row.token), server.reachableAt)
  return problem
    ? { state: 'certificate', detail: problem, served: true }
    : { state: 'ready', detail: null, served: true }
}

/** A key of each project that anyone may see, and that the gateway accepts. */
async function publicKeysOf(rows: DomainWithProject[]) {
  const made = await gatewayKeysByProject()
  return new Map(
    rows.map((row) => {
      const known = made.get(row.project_ref)
      const first =
        row.project_ref === 'default'
          ? defaultStack().anonKey
          : openAnonKey(row.project_ref, row.anon_key)
      const key =
        known?.legacy === false ? known.keys.find((entry) => entry.role === 'anon')?.key : first
      return [row.project_ref, key ?? null] as const
    })
  )
}

/**
 * Once after a start: gives the Auth service of every project the right addresses. Projects
 * made by older versions had links in their emails that led to the default project, and
 * downloaded the email texts of the default project instead of their own.
 */
export async function writeAuthAddresses(stacks: ProjectStack[]): Promise<void> {
  if (sync.authWritten) return
  const active = new Map(
    (await listDomains())
      .filter((row) => row.state === 'active')
      .map((row) => [row.project_ref, row.hostname])
  )
  for (const stack of stacks) {
    try {
      await writeAuthAddress(stack.ref, active.get(stack.ref) ?? null)
      runWithProjectStack(stack, refreshAuthEnvFile)
    } catch (error) {
      console.error(`Could not write the addresses of the Auth service of ${stack.ref}:`, error)
    }
  }
  sync.authWritten = true
}
