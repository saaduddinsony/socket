// Custom domains: a project's API under a domain of its owner, with a certificate.
//
// Three things have to be true before a domain works, and the page shows each one:
//   1. its DNS record points at this server,
//   2. requests for it arrive at this server's gateway,
//   3. a certificate for it is served.
// Studio only keeps the list and looks; the program on ports 80 and 443 does the serving
// (provisioner/edge.mjs says which program that is on which kind of install).

import crypto from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import https from 'node:https'
import http from 'node:http'
import { isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'

import {
  callProvisioner,
  defaultStack,
  provisionerConfigured,
  runWithDefaultStack,
} from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'

function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export class CustomDomainInputError extends Error {}

export const MAX_DOMAINS_PER_PROJECT = 10
export const DOMAIN_CHECK_PATH = '/.well-known/socket-domain-check'

// ---------------------------------------------------------------------------
// Names and records
// ---------------------------------------------------------------------------

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

/** The domain as it is stored: lowercase, no protocol, path, port or final dot. */
export function cleanDomain(input: unknown): string {
  if (typeof input !== 'string') throw new CustomDomainInputError('Enter a domain name')
  const name = input
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/\.$/, '')
  if (!name) throw new CustomDomainInputError('Enter a domain name')
  if (name.includes(':')) throw new CustomDomainInputError('Enter the domain without a port')
  if (name.startsWith('*.')) {
    throw new CustomDomainInputError(
      'A domain with a star is not supported. Add each name on its own.'
    )
  }
  if (isIP(name)) throw new CustomDomainInputError('Enter a domain name, not an address')
  if (!DOMAIN.test(name)) {
    throw new CustomDomainInputError(`"${name.slice(0, 80)}" is not a domain name`)
  }
  if (/(^|\.)(localhost|local|internal|test|example|invalid)$/.test(name)) {
    throw new CustomDomainInputError('This name cannot get a certificate. Use a domain you own.')
  }
  return name
}

/** The address people reach this server at, as the operator set it. */
export function serverHost(publicUrl = defaultStack().publicUrl): string | null {
  try {
    const host = new URL(publicUrl || '').hostname.toLowerCase()
    if (!host || host === 'localhost' || host === 'kong' || /^127\./.test(host)) return null
    return host
  } catch {
    return null
  }
}

/** Two labels, or three under a short country ending such as co.uk: a name that cannot be a CNAME. */
export function isRootDomain(domain: string): boolean {
  const labels = domain.split('.')
  if (labels.length === 2) return true
  return (
    labels.length === 3 &&
    labels[2].length === 2 &&
    ['co', 'com', 'org', 'net', 'gov', 'ac', 'edu'].includes(labels[1])
  )
}

export type DnsRecord = { type: 'A' | 'AAAA' | 'CNAME'; name: string; value: string }

/**
 * The DNS record to add at the company the domain is registered with.
 * `addresses` are the addresses this server's own name resolves to.
 */
export function recordsFor(domain: string, host: string | null, addresses: string[]): DnsRecord[] {
  const records: DnsRecord[] = []
  const byAddress = () => {
    for (const address of addresses) {
      records.push({ type: isIP(address) === 6 ? 'AAAA' : 'A', name: domain, value: address })
    }
  }
  if (!host) return records
  if (isIP(host)) {
    records.push({ type: isIP(host) === 6 ? 'AAAA' : 'A', name: domain, value: host })
  } else if (isRootDomain(domain)) {
    byAddress()
  } else {
    records.push({ type: 'CNAME', name: domain, value: host })
  }
  return records
}

// ---------------------------------------------------------------------------
// Looking
// ---------------------------------------------------------------------------

export type DnsCheck = {
  /** Addresses the domain resolves to now */
  found: string[]
  /** The name its CNAME record points at, if it has one */
  cname: string | null
  /** Addresses of this server, as far as its own name tells */
  expected: string[]
  /** true: points here. false: points elsewhere or nowhere. null: this server's address is not known */
  matches: boolean | null
}

export type EdgeCheck = {
  /** The gateway of this server answered for the domain */
  reaches: boolean
  /** Why not, in words for the page */
  problem: string | null
  /** Where Studio asked from: the public address, or inside the server when that failed */
  from: 'outside' | 'inside'
  certificate: {
    /** Browsers accept it for this domain */
    trusted: boolean
    issuer: string
    validTo: string
    names: string[]
    problem: string | null
  } | null
}

export type DomainLookups = {
  resolve: (name: string) => Promise<{ addresses: string[]; cname: string | null }>
  probe: (domain: string, token: string) => Promise<EdgeCheck>
  /** Waiting for the edge to pick a new domain up */
  pause: (milliseconds: number) => Promise<void>
}

async function resolveName(name: string) {
  if (isIP(name)) return { addresses: [name], cname: null }
  const resolver = new Resolver({ timeout: 4000, tries: 2 })
  const [v4, v6, cname] = await Promise.all([
    resolver.resolve4(name).catch(() => [] as string[]),
    resolver.resolve6(name).catch(() => [] as string[]),
    resolver.resolveCname(name).catch(() => [] as string[]),
  ])
  return { addresses: [...v4, ...v6], cname: cname[0]?.replace(/\.$/, '').toLowerCase() ?? null }
}

function request(
  secure: boolean,
  connectTo: string,
  domain: string,
  path: string
): Promise<{ status: number; body: string; socket: TLSSocket | null }> {
  return new Promise((resolve, reject) => {
    const options = {
      host: connectTo,
      servername: domain,
      path,
      method: 'GET',
      headers: { Host: domain, 'User-Agent': 'socket-domain-check' },
      // Looked at below: a certificate that is not there yet is a finding, not a failure
      rejectUnauthorized: false,
      timeout: 20_000,
      agent: false as const,
    }
    const req = (secure ? https : http).request(options, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        if (body.length < 4096) body += chunk
      })
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          body,
          socket: secure ? (response.socket as TLSSocket) : null,
        })
      )
    })
    req.on('timeout', () => req.destroy(new Error('no answer within 20 seconds')))
    req.on('error', reject)
    req.end()
  })
}

const tokenIn = (body: string) => {
  try {
    return String(JSON.parse(body)?.socket ?? '')
  } catch {
    return ''
  }
}

const reason = (error: unknown) => {
  const code = (error as { code?: string })?.code
  if (code === 'ENOTFOUND') return 'the name does not resolve'
  if (code === 'ECONNREFUSED') return 'the connection was refused'
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH') return 'the server did not answer'
  return (error as Error)?.message || 'the connection failed'
}

/**
 * Asks for the check value the way a visitor would: through the domain's public address.
 * Some servers cannot reach their own public address. Then the program that serves the
 * domain is asked directly, inside the server, for the same name.
 */
async function probeDomain(domain: string, token: string): Promise<EdgeCheck> {
  const outside = await probeAt(domain, domain, token)
  const inside = lastEdge.container?.running
    ? lastEdge.kind === 'traefik'
      ? lastEdge.proxy
      : lastEdge.container.name
    : null
  if (outside.reaches || !inside) return outside
  const fromInside = await probeAt(inside, domain, token)
  return fromInside.reaches ? { ...fromInside, from: 'inside' } : outside
}

/** Over HTTPS and then over plain HTTP. */
async function probeAt(connectTo: string, domain: string, token: string): Promise<EdgeCheck> {
  let certificate: EdgeCheck['certificate'] = null
  let problem: string | null = null
  let reaches = false
  try {
    const answer = await request(true, connectTo, domain, DOMAIN_CHECK_PATH)
    const socket = answer.socket!
    const peer = socket.getPeerCertificate()
    if (peer && Object.keys(peer).length) {
      const names = String(peer.subjectaltname ?? '')
        .split(',')
        .map((entry) => entry.trim().replace(/^DNS:/, ''))
        .filter(Boolean)
      certificate = {
        trusted: socket.authorized,
        issuer: String(peer.issuer?.O ?? peer.issuer?.CN ?? ''),
        validTo: new Date(peer.valid_to).toISOString(),
        names,
        problem: socket.authorized ? null : certificateProblem(String(socket.authorizationError)),
      }
    }
    reaches = tokenIn(answer.body) === token
    if (!reaches) problem = `Another program answered for the domain (status ${answer.status}).`
  } catch (error) {
    problem = `HTTPS: ${reason(error)}.`
  }
  if (!reaches) {
    try {
      const answer = await request(false, connectTo, domain, DOMAIN_CHECK_PATH)
      reaches = tokenIn(answer.body) === token
      if (reaches) problem = null
    } catch (error) {
      if (!problem) problem = `HTTP: ${reason(error)}.`
    }
  }
  return { reaches, problem: reaches ? null : problem, certificate, from: 'outside' }
}

export function certificateProblem(code: string): string {
  if (/SELF_SIGNED|UNABLE_TO_VERIFY_LEAF|UNABLE_TO_GET_ISSUER/.test(code)) {
    return 'It is a placeholder that browsers do not accept. A real one has not been issued yet.'
  }
  if (/ALTNAME/.test(code)) return 'It was issued for another name.'
  if (/EXPIRED/.test(code)) return 'It has expired.'
  return `Browsers do not accept it (${code}).`
}

const realLookups: DomainLookups = {
  resolve: resolveName,
  probe: probeDomain,
  pause: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

type Row = {
  id: string
  project_ref: string
  domain: string
  points_here: boolean
  forced: boolean
  checked_at: string | null
  check_result: { dns: DnsCheck; edge: EdgeCheck } | null
  created_at: string
}

export type CustomDomain = {
  id: string
  domain: string
  /** Socket serves it: its DNS points here, or the operator said to use it anyway */
  active: boolean
  forced: boolean
  records: DnsRecord[]
  checkedAt: string | null
  dns: DnsCheck | null
  edge: EdgeCheck | null
  createdAt: string
}

let isTableReady = false

async function ensureTable() {
  if (isTableReady) return
  const { error } = await executeQuery({
    query: `
      CREATE TABLE IF NOT EXISTS _socket_metadata.custom_domains (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        project_ref text NOT NULL,
        domain text NOT NULL UNIQUE,
        points_here boolean NOT NULL DEFAULT false,
        forced boolean NOT NULL DEFAULT false,
        checked_at timestamptz,
        check_result jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS custom_domains_project ON _socket_metadata.custom_domains (project_ref);
      REVOKE ALL ON _socket_metadata.custom_domains FROM PUBLIC, anon, authenticated;`,
  })
  if (error) throw error
  isTableReady = true
}

export function resetCustomDomainsForTests() {
  isTableReady = false
}

const COLUMNS = `id::text, project_ref, domain, points_here, forced, checked_at, check_result, created_at`

async function rowsOf(where = '', parameters: unknown[] = []): Promise<Row[]> {
  await ensureTable()
  const { data, error } = await executeQuery<Row>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.custom_domains ${where} ORDER BY id`,
    parameters,
  })
  if (error) throw error
  return data ?? []
}

async function serverAddresses(lookups: DomainLookups) {
  const host = serverHost()
  if (!host) return { host, addresses: [] as string[] }
  const { addresses } = await lookups.resolve(host).catch(() => ({ addresses: [] as string[] }))
  return { host, addresses }
}

function toPublic(row: Row, host: string | null, addresses: string[]): CustomDomain {
  return {
    id: row.id,
    domain: row.domain,
    active: row.points_here || row.forced,
    forced: row.forced,
    records: recordsFor(row.domain, host, addresses),
    checkedAt: row.checked_at,
    dns: row.check_result?.dns ?? null,
    edge: row.check_result?.edge ?? null,
    createdAt: row.created_at,
  }
}

/** The value the gateway answers the check with. Different on every server, and not a key. */
export function domainCheckToken(serviceKey = defaultStack().serviceKey): string {
  return crypto.createHmac('sha256', serviceKey || 'socket').update('socket-domain-check').digest('hex')
}

export type EdgeInfo = {
  kind: 'traefik' | 'own' | 'platform' | 'unknown'
  proxy: string | null
  platform: 'openship' | 'other' | null
  container: { name: string; running: boolean } | null
  note?: string
  /** Why the edge could not be set up, when it could not */
  error?: string
}

let lastEdge: EdgeInfo = { kind: 'unknown', proxy: null, platform: null, container: null }

/**
 * Tells the helper which domains to serve. Cheap when nothing changed. A server without
 * the helper keeps the list; the page then says that the domains are not served.
 */
export async function syncEdge(): Promise<EdgeInfo> {
  const rows = await rowsOf()
  if (!provisionerConfigured()) {
    lastEdge = {
      kind: 'unknown',
      proxy: null,
      platform: null,
      container: null,
      error:
        'This server has no project helper service, which is needed to serve custom domains. Update docker-compose.yml to the current release.',
    }
    return lastEdge
  }
  try {
    lastEdge = await callProvisioner<EdgeInfo>('POST', '/edge', {
      domains: rows.filter((row) => row.points_here || row.forced).map((row) => row.domain),
      standby: rows.length > 0,
    })
  } catch (error) {
    lastEdge = { ...lastEdge, error: (error as Error).message }
  }
  return lastEdge
}

/** What the gateway needs: the domains of each project, and the check route for all of them. */
export async function domainsForGateway(): Promise<{
  byRef: Record<string, string[]>
  check: { token: string; domains: string[] } | undefined
}> {
  const rows = await rowsOf().catch(() => [] as Row[])
  const byRef: Record<string, string[]> = {}
  for (const row of rows) {
    if (row.points_here || row.forced) (byRef[row.project_ref] ??= []).push(row.domain)
  }
  return {
    byRef,
    check: rows.length
      ? { token: domainCheckToken(), domains: rows.map((row) => row.domain) }
      : undefined,
  }
}

export async function listCustomDomains(
  projectRef: string,
  lookups: DomainLookups = realLookups
): Promise<{ domains: CustomDomain[]; edge: EdgeInfo; serverHost: string | null }> {
  const rows = await rowsOf('WHERE project_ref = $1', [projectRef])
  const { host, addresses } = await serverAddresses(lookups)
  return {
    domains: rows.map((row) => toPublic(row, host, addresses)),
    edge: rows.length ? await syncEdge() : lastEdge,
    serverHost: host,
  }
}

export async function addCustomDomain(projectRef: string, input: unknown): Promise<CustomDomain> {
  const domain = cleanDomain(input)
  const host = serverHost()
  if (host && domain === host) {
    throw new CustomDomainInputError('This is the address of the server itself')
  }
  const existing = await rowsOf('WHERE project_ref = $1', [projectRef])
  if (existing.length >= MAX_DOMAINS_PER_PROJECT) {
    throw new CustomDomainInputError(
      `A project can have at most ${MAX_DOMAINS_PER_PROJECT} custom domains`
    )
  }
  const { data, error } = await executeQuery<Row>({
    query: `
      INSERT INTO _socket_metadata.custom_domains (project_ref, domain)
      VALUES ($1, $2) ON CONFLICT (domain) DO NOTHING RETURNING ${COLUMNS}`,
    parameters: [projectRef, domain],
  })
  if (error) throw error
  if (!data?.length) {
    throw new CustomDomainInputError(`${domain} is already used by a project on this server`)
  }
  return toPublic(data[0], host, [])
}

/**
 * Looks at one domain: DNS, whether it arrives here, and its certificate. Saves what it
 * saw. A domain that points here is served from then on.
 */
export async function checkCustomDomain(
  projectRef: string,
  id: string,
  { force }: { force?: boolean } = {},
  lookups: DomainLookups = realLookups
): Promise<CustomDomain | null> {
  const [row] = await rowsOf('WHERE project_ref = $1 AND id = $2::bigint', [projectRef, id])
  if (!row) return null
  const { host, addresses: expected } = await serverAddresses(lookups)
  const resolved = await lookups
    .resolve(row.domain)
    .catch(() => ({ addresses: [] as string[], cname: null }))
  const dns: DnsCheck = {
    found: resolved.addresses,
    cname: resolved.cname,
    expected,
    matches: expected.length
      ? resolved.addresses.length > 0 &&
        resolved.addresses.every((address) => expected.includes(address))
      : null,
  }
  let edge = await lookups.probe(row.domain, domainCheckToken())
  const forced = force === undefined ? row.forced : force
  const pointsHere = dns.matches === true || edge.reaches
  const becameActive = (pointsHere || forced) && !(row.points_here || row.forced)

  const save = (result: { dns: DnsCheck; edge: EdgeCheck }) =>
    executeQuery<Row>({
      query: `
        UPDATE _socket_metadata.custom_domains
        SET points_here = $2, forced = $3, checked_at = now(), check_result = $4::jsonb
        WHERE id = $1::bigint RETURNING ${COLUMNS}`,
      parameters: [row.id, pointsHere, forced, JSON.stringify(result)],
    })
  let saved = await save({ dns, edge })
  if (saved.error) throw saved.error

  if (becameActive || pointsHere !== row.points_here || forced !== row.forced) {
    await syncEdge()
  }
  if (becameActive) {
    // The edge now serves the domain and asks for its certificate. Look once more, so the
    // page shows the result of this click and not the state before it.
    await lookups.pause(3000)
    edge = await lookups.probe(row.domain, domainCheckToken())
    saved = await save({ dns, edge })
    if (saved.error) throw saved.error
  }
  return toPublic(saved.data![0], host, expected)
}

export async function removeCustomDomain(projectRef: string, id: string): Promise<boolean> {
  await ensureTable()
  const { data, error } = await executeQuery<{ id: string }>({
    query: `DELETE FROM _socket_metadata.custom_domains WHERE project_ref = $1 AND id = $2::bigint RETURNING id::text`,
    parameters: [projectRef, id],
  })
  if (error) throw error
  if (!data?.length) return false
  await syncEdge()
  return true
}

/** A project that is deleted gives its domains back. */
export async function removeCustomDomainsOfProject(projectRef: string) {
  await ensureTable()
  await executeQuery({
    query: `DELETE FROM _socket_metadata.custom_domains WHERE project_ref = $1`,
    parameters: [projectRef],
  })
  await syncEdge()
}

/** Socket's own edge asks this before it gets a certificate for a name. */
export async function isServedDomain(name: unknown): Promise<boolean> {
  let domain: string
  try {
    domain = cleanDomain(name)
  } catch {
    return false
  }
  const rows = await rowsOf('WHERE domain = $1 AND (points_here OR forced)', [domain])
  return rows.length > 0
}

/** The first working domain of a project, for showing its API address. */
export async function activeDomainOf(projectRef: string): Promise<string | null> {
  const rows = await rowsOf('WHERE project_ref = $1 AND (points_here OR forced)', [projectRef])
  return rows[0]?.domain ?? null
}

/** Every minute: keeps the edge container in line with the list, also after a restart. */
export async function runCustomDomains() {
  const rows = await rowsOf()
  if (rows.length === 0 && lastEdge.kind === 'unknown') return
  await syncEdge()
}
