import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const executeQuery = vi.fn()
vi.mock('./query', () => ({ executeQuery: (options: unknown) => executeQuery(options) }))
vi.mock('./project-stack', () => ({ runWithDefaultStack: (run: () => unknown) => run() }))

const queryLogsAfter = vi.fn()
vi.mock('./log-store', () => ({
  logStoreUrl: () => process.env.SOCKET_LOGS_URL,
  queryLogsAfter: (...args: unknown[]) => queryLogsAfter(...args),
}))

const line = (time: string, message = 'hello') => ({
  id: time,
  time,
  service: 'auth',
  level: 'info' as const,
  message,
  fields: { status: '200' },
})

const row = {
  id: '5b0d6c1e-0000-4000-8000-000000000001',
  project_ref: 'shop',
  name: 'Grafana',
  kind: 'loki',
  url: 'https://loki.example.com/loki/api/v1/push',
  headers: { Authorization: 'Bearer key-of-the-tool' },
  services: [],
  enabled: true,
  cursor: '2026-12-27T00:59:00.000Z',
  last_error: null,
  last_sent_at: null,
  lines_sent: 0,
  created_at: '2026-12-27T00:00:00.000Z',
  target: '',
}
// What counts is the sealed copy. This test has no key, so it is readable here.
row.target = JSON.stringify({
  kind: row.kind,
  url: row.url,
  headers: row.headers,
  services: row.services,
})

const NOW = Date.parse('2026-12-27T01:00:00.000Z')

describe('destinations for logs', () => {
  beforeEach(() => {
    vi.resetModules()
    executeQuery.mockReset()
    queryLogsAfter.mockReset()
    vi.stubEnv('SOCKET_LOGS_URL', 'http://logs:9428')
    delete (globalThis as { __socketLogDrainsRunning?: boolean }).__socketLogDrainsRunning
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('reads headers from lines and refuses what would break a request', async () => {
    const { parseHeaders } = await import('./log-drains')
    expect(parseHeaders('Authorization: Bearer a:b\n\nX-Scope-OrgID: 1')).toEqual({
      Authorization: 'Bearer a:b',
      'X-Scope-OrgID': '1',
    })
    expect(parseHeaders(undefined)).toEqual({})
    expect(() => parseHeaders('no colon here')).toThrow(/Name: value/)
    expect(() => parseHeaders('Content-Type: text/plain')).toThrow(/set by Socket/)
    expect(() => parseHeaders({ 'X-Key': 'a\r\nHost: evil' })).toThrow(/not usable/)
    expect(() => parseHeaders('Bad Name: x')).toThrow(/not a header name/)
  })

  it('checks a destination before it is kept', async () => {
    const { validateLogDrain } = await import('./log-drains')
    const good = { name: ' Grafana ', kind: 'loki', url: 'https://loki.example.com/push' }
    expect(validateLogDrain(good)).toMatchObject({ name: 'Grafana', kind: 'loki', headers: {} })
    expect(() => validateLogDrain({ ...good, name: '' })).toThrow(/name/)
    expect(() => validateLogDrain({ ...good, kind: 'syslog' })).toThrow(/kind/)
    expect(() => validateLogDrain({ ...good, url: 'ftp://example.com' })).toThrow(/https/)
    expect(() => validateLogDrain({ ...good, url: 'file:///etc/passwd' })).toThrow(/https/)
    expect(() => validateLogDrain({ ...good, url: 'https://u:p@example.com' })).toThrow(
      /own fields/
    )
    expect(() => validateLogDrain({ ...good, services: ['auth', 'a b'] })).toThrow(/services/)
  })

  it('never takes the log store itself as a destination', async () => {
    const { validateLogDrain } = await import('./log-drains')
    expect(() =>
      validateLogDrain({ name: 'x', kind: 'http', url: 'http://logs:9428/insert/jsonline' })
    ).toThrow(/own log store/)
  })

  it('turns a user name and password into one header', async () => {
    const { validateLogDrain } = await import('./log-drains')
    const input = {
      name: 'x',
      kind: 'http',
      url: 'https://example.com',
      username: 'me',
      password: 'pw',
    }
    expect(validateLogDrain(input).headers).toEqual({
      Authorization: `Basic ${Buffer.from('me:pw').toString('base64')}`,
    })
    expect(() => validateLogDrain({ ...input, headers: 'authorization: Bearer x' })).toThrow(
      /not both/
    )
  })

  it('writes both formats', async () => {
    const { toHttpBody, toLokiBody, toUnixNanos } = await import('./log-drains')
    expect(toUnixNanos('2026-12-27T00:00:00.123456789Z')).toBe('1798329600123456789')
    expect(toUnixNanos('2026-12-27T00:00:00Z')).toBe('1798329600000000000')

    const lines = [line('2026-12-27T00:00:00.5Z', 'one'), line('2026-12-27T00:00:01Z', 'two')]
    expect(JSON.parse(toHttpBody('shop', lines))[0]).toEqual({
      status: '200',
      timestamp: '2026-12-27T00:00:00.5Z',
      project: 'shop',
      service: 'auth',
      level: 'info',
      message: 'one',
      source: 'socket',
    })
    expect(JSON.parse(toLokiBody('shop', lines))).toEqual({
      streams: [
        {
          stream: { job: 'socket', project: 'shop', service: 'auth', level: 'info' },
          values: [
            ['1798329600500000000', 'one'],
            ['1798329601000000000', 'two'],
          ],
        },
      ],
    })
  })

  it('shows the names of headers and never their values', async () => {
    executeQuery.mockResolvedValue({ data: [row], error: null })
    const { listLogDrains } = await import('./log-drains')
    const [drain] = await listLogDrains('shop')
    expect(drain.headerNames).toEqual(['Authorization'])
    expect(JSON.stringify(drain)).not.toContain('key-of-the-tool')
  })

  it('sends the new lines and remembers where it stopped', async () => {
    executeQuery.mockImplementation(async ({ query }: { query: string }) => ({
      data: query.includes('WHERE enabled') ? [row] : [],
      error: null,
    }))
    queryLogsAfter.mockResolvedValueOnce([
      line('2026-12-27T00:59:10.000000001Z'),
      line('2026-12-27T00:59:20.000000002Z'),
    ])
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    const { runLogDrains } = await import('./log-drains')
    await runLogDrains(NOW)

    expect(queryLogsAfter).toHaveBeenCalledWith(
      {
        projectRef: 'shop',
        services: [],
        after: '2026-12-27T00:59:00.000Z',
        // Lines of the last seconds may still be on their way into the store
        until: '2026-12-27T00:59:50.000Z',
      },
      1000
    )
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(row.url)
    expect(request.redirect).toBe('manual')
    expect(request.headers).toMatchObject({ Authorization: 'Bearer key-of-the-tool' })

    const update = executeQuery.mock.calls
      .map(([call]) => call)
      .find((call) => /SET cursor/.test(call.query))
    expect(update.parameters).toEqual([row.id, '2026-12-27T00:59:20.000000002Z', null, 2])
  })

  it('keeps its place and says why when the destination refuses', async () => {
    executeQuery.mockImplementation(async ({ query }: { query: string }) => ({
      data: query.includes('WHERE enabled') ? [row] : [],
      error: null,
    }))
    queryLogsAfter.mockResolvedValueOnce([line('2026-12-27T00:59:10Z')])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('bad key', { status: 401 })))

    const { runLogDrains } = await import('./log-drains')
    await runLogDrains(NOW)

    const update = executeQuery.mock.calls
      .map(([call]) => call)
      .find((call) => /SET cursor/.test(call.query))
    expect(update.parameters).toEqual([
      row.id,
      row.cursor,
      'The destination answered 401: bad key',
      0,
    ])
  })

  it('does not follow a destination that points somewhere else', async () => {
    executeQuery.mockResolvedValue({ data: [row], error: null })
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example' } })
        )
    )
    const { testLogDrain } = await import('./log-drains')
    expect(await testLogDrain('shop', row.id)).toMatch(/points to another address/)
  })

  it('does nothing on a server without a log store', async () => {
    vi.stubEnv('SOCKET_LOGS_URL', '')
    const { runLogDrains } = await import('./log-drains')
    await runLogDrains(NOW)
    expect(executeQuery).not.toHaveBeenCalled()
  })
})
