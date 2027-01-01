import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  addCustomDomain,
  certificateProblem,
  checkCustomDomain,
  cleanDomain,
  domainCheckToken,
  domainsForGateway,
  isRootDomain,
  isServedDomain,
  listCustomDomains,
  MAX_DOMAINS_PER_PROJECT,
  recordsFor,
  removeCustomDomain,
  resetCustomDomainsForTests,
  serverHost,
  type DomainLookups,
  type EdgeCheck,
} from './custom-domains'

type Row = Record<string, any>
const table: Row[] = []
let nextId = 1

// A stand-in for the one table, answering the statements the module sends
const executeQuery = vi.fn(async ({ query, parameters = [] }: { query: string; parameters?: any[] }) => {
  const sql = query.replace(/\s+/g, ' ').trim()
  if (sql.startsWith('CREATE TABLE')) return { data: [] }
  if (sql.startsWith('INSERT')) {
    if (table.some((row) => row.domain === parameters[1])) return { data: [] }
    const row = {
      id: String(nextId++),
      project_ref: parameters[0],
      domain: parameters[1],
      points_here: false,
      forced: false,
      checked_at: null,
      check_result: null,
      created_at: '2026-12-27T00:00:00.000Z',
    }
    table.push(row)
    return { data: [row] }
  }
  if (sql.startsWith('UPDATE')) {
    const row = table.find((item) => item.id === parameters[0])!
    Object.assign(row, {
      points_here: parameters[1],
      forced: parameters[2],
      checked_at: 'now',
      check_result: JSON.parse(parameters[3]),
    })
    return { data: [row] }
  }
  if (sql.startsWith('DELETE')) {
    const before = table.length
    const kept = table.filter(
      (row) => !(row.project_ref === parameters[0] && (parameters[1] === undefined || row.id === parameters[1]))
    )
    table.length = 0
    table.push(...kept)
    return { data: before === table.length ? [] : [{ id: parameters[1] }] }
  }
  let rows = [...table]
  if (sql.includes('WHERE project_ref = $1 AND id = $2')) {
    rows = rows.filter((row) => row.project_ref === parameters[0] && row.id === parameters[1])
  } else if (sql.includes('WHERE project_ref = $1 AND (points_here OR forced)')) {
    rows = rows.filter((row) => row.project_ref === parameters[0] && (row.points_here || row.forced))
  } else if (sql.includes('WHERE project_ref = $1')) {
    rows = rows.filter((row) => row.project_ref === parameters[0])
  } else if (sql.includes('WHERE domain = $1')) {
    rows = rows.filter((row) => row.domain === parameters[0] && (row.points_here || row.forced))
  }
  return { data: rows }
})

vi.mock('./query', () => ({ executeQuery: (options: any) => executeQuery(options) }))

const callProvisioner = vi.fn(async (_method: string, _path: string, _body?: any) => ({
  kind: 'own',
  proxy: null,
  platform: null,
  container: { name: 'default-edge', running: true },
}))
vi.mock('./project-stack', async () => {
  const actual = await vi.importActual<typeof import('./project-stack')>('./project-stack')
  return {
    ...actual,
    provisionerConfigured: () => true,
    callProvisioner: (method: string, path: string, body?: any) => callProvisioner(method, path, body),
  }
})

const SERVER = '203.0.113.10'
const edgeAnswer = (over: Partial<EdgeCheck> = {}): EdgeCheck => ({
  reaches: false,
  problem: 'HTTPS: the connection was refused.',
  certificate: null,
  from: 'outside',
  ...over,
})
const lookups = (addresses: Record<string, string[]>, probe: () => EdgeCheck): DomainLookups => ({
  resolve: async (name) => ({ addresses: addresses[name] ?? [], cname: null }),
  probe: async () => probe(),
  pause: async () => {},
})

beforeEach(() => {
  table.length = 0
  nextId = 1
  executeQuery.mockClear()
  callProvisioner.mockClear()
  resetCustomDomainsForTests()
  vi.stubEnv('SUPABASE_PUBLIC_URL', 'https://socket.example.net')
  vi.stubEnv('SUPABASE_SERVICE_KEY', 'service-key-of-this-server')
})

describe('cleanDomain', () => {
  it.each([
    ['API.Example.com', 'api.example.com'],
    ['https://api.example.com/rest/v1?x=1', 'api.example.com'],
    [' api.example.com. ', 'api.example.com'],
  ])('reads %s as %s', (input, expected) => expect(cleanDomain(input)).toBe(expected))

  it.each([
    '',
    'example',
    '*.example.com',
    'api.example.com:8443',
    '203.0.113.10',
    'app.localhost',
    'my.server.internal',
    'a_b.example.com',
    42,
  ])('refuses %s', (input) => expect(() => cleanDomain(input)).toThrow())
})

describe('the record to add', () => {
  it('is a CNAME to the server for a subdomain', () => {
    expect(recordsFor('api.example.com', 'socket.example.net', [SERVER])).toEqual([
      { type: 'CNAME', name: 'api.example.com', value: 'socket.example.net' },
    ])
  })

  it('is the address for a domain without a subdomain, which cannot be a CNAME', () => {
    expect(isRootDomain('example.com')).toBe(true)
    expect(isRootDomain('example.co.uk')).toBe(true)
    expect(isRootDomain('api.example.com')).toBe(false)
    expect(recordsFor('example.com', 'socket.example.net', [SERVER, '2001:db8::1'])).toEqual([
      { type: 'A', name: 'example.com', value: SERVER },
      { type: 'AAAA', name: 'example.com', value: '2001:db8::1' },
    ])
  })

  it('is the address when the server itself is reached by address', () => {
    expect(recordsFor('api.example.com', SERVER, [SERVER])).toEqual([
      { type: 'A', name: 'api.example.com', value: SERVER },
    ])
  })

  it('cannot be named when the server does not know its public address', () => {
    expect(serverHost('http://localhost:8000')).toBeNull()
    expect(serverHost('')).toBeNull()
    expect(recordsFor('api.example.com', null, [])).toEqual([])
  })
})

describe('adding a domain', () => {
  it('keeps it for the project and shows the record to add', async () => {
    const domain = await addCustomDomain('default', 'API.example.com')
    expect(domain).toMatchObject({ domain: 'api.example.com', active: false })
    const listed = await listCustomDomains(
      'default',
      lookups({ 'socket.example.net': [SERVER] }, () => edgeAnswer())
    )
    expect(listed.domains[0].records).toEqual([
      { type: 'CNAME', name: 'api.example.com', value: 'socket.example.net' },
    ])
    expect(listed.serverHost).toBe('socket.example.net')
  })

  it('refuses a domain another project has, the server itself, and an eleventh one', async () => {
    await addCustomDomain('default', 'api.example.com')
    await expect(addCustomDomain('acmeshop', 'api.example.com')).rejects.toThrow(/already used/)
    await expect(addCustomDomain('default', 'socket.example.net')).rejects.toThrow(/server itself/)
    for (let i = 1; i < MAX_DOMAINS_PER_PROJECT; i++) await addCustomDomain('default', `n${i}.example.com`)
    await expect(addCustomDomain('default', 'last.example.com')).rejects.toThrow(/at most/)
  })
})

describe('checking a domain', () => {
  it('waits while the record is missing, and serves nothing', async () => {
    const { id } = await addCustomDomain('default', 'api.example.com')
    const checked = await checkCustomDomain(
      'default',
      id,
      {},
      lookups({ 'socket.example.net': [SERVER] }, () => edgeAnswer())
    )
    expect(checked).toMatchObject({ active: false, dns: { found: [], matches: false } })
    expect(await isServedDomain('api.example.com')).toBe(false)
    expect((await domainsForGateway()).byRef).toEqual({})
  })

  it('serves the domain once its record points here, and looks again for the certificate', async () => {
    const { id } = await addCustomDomain('acmeshop', 'api.example.com')
    const probe = vi
      .fn<() => EdgeCheck>()
      .mockReturnValueOnce(edgeAnswer())
      .mockReturnValue(
        edgeAnswer({
          reaches: true,
          problem: null,
          certificate: { trusted: true, issuer: "Let's Encrypt", validTo: '2027-03-27T00:00:00.000Z', names: ['api.example.com'], problem: null },
        })
      )
    const checked = await checkCustomDomain(
      'acmeshop',
      id,
      {},
      lookups({ 'socket.example.net': [SERVER], 'api.example.com': [SERVER] }, probe)
    )
    expect(probe).toHaveBeenCalledTimes(2)
    expect(checked).toMatchObject({ active: true, dns: { matches: true }, edge: { reaches: true } })
    expect(callProvisioner).toHaveBeenCalledWith('POST', '/edge', {
      domains: ['api.example.com'],
      standby: true,
    })
    expect(await isServedDomain('API.example.com')).toBe(true)
    expect(await domainsForGateway()).toEqual({
      byRef: { acmeshop: ['api.example.com'] },
      check: { token: domainCheckToken(), domains: ['api.example.com'] },
    })
  })

  it('does not serve a domain that points at another server', async () => {
    const { id } = await addCustomDomain('default', 'api.example.com')
    const checked = await checkCustomDomain(
      'default',
      id,
      {},
      lookups({ 'socket.example.net': [SERVER], 'api.example.com': ['198.51.100.7'] }, () => edgeAnswer())
    )
    expect(checked).toMatchObject({ active: false, dns: { matches: false, found: ['198.51.100.7'] } })
    expect(await isServedDomain('api.example.com')).toBe(false)
  })

  it('serves a domain behind a proxy when requests for it arrive, or when told to', async () => {
    const first = await addCustomDomain('default', 'api.example.com')
    const arrived = await checkCustomDomain(
      'default',
      first.id,
      {},
      lookups({ 'socket.example.net': [SERVER], 'api.example.com': ['198.51.100.7'] }, () =>
        edgeAnswer({ reaches: true, problem: null })
      )
    )
    expect(arrived?.active).toBe(true)

    const second = await addCustomDomain('default', 'b.example.com')
    const forced = await checkCustomDomain(
      'default',
      second.id,
      { force: true },
      lookups({ 'socket.example.net': [SERVER], 'b.example.com': ['198.51.100.7'] }, () => edgeAnswer())
    )
    expect(forced).toMatchObject({ active: true, forced: true })
  })

  it('cannot be asked about a domain of another project', async () => {
    const { id } = await addCustomDomain('acmeshop', 'api.example.com')
    expect(await checkCustomDomain('default', id, {}, lookups({}, () => edgeAnswer()))).toBeNull()
    expect(await removeCustomDomain('default', id)).toBe(false)
    expect(await removeCustomDomain('acmeshop', id)).toBe(true)
  })
})

describe('the check value', () => {
  it('differs per server and is not the key it is made from', () => {
    const token = domainCheckToken('service-key-a')
    expect(token).toMatch(/^[a-f0-9]{64}$/)
    expect(token).not.toBe(domainCheckToken('service-key-b'))
    expect(token).not.toContain('service-key-a')
  })
})

describe('certificateProblem', () => {
  it('says in words why browsers refuse a certificate', () => {
    expect(certificateProblem('DEPTH_ZERO_SELF_SIGNED_CERT')).toMatch(/placeholder/)
    expect(certificateProblem('ERR_TLS_CERT_ALTNAME_INVALID')).toMatch(/another name/)
    expect(certificateProblem('CERT_HAS_EXPIRED')).toMatch(/expired/)
  })
})
