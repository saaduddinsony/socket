import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const filter = {
  projectRef: 'default',
  from: '2026-12-27T00:00:00.000Z',
  to: '2026-12-27T01:00:00.000Z',
}

describe('the log store', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('SOCKET_LOGS_URL', 'http://logs:9428')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('always limits a query to the project, and quotes what the user typed', async () => {
    const { buildLogFilter } = await import('./log-store')
    expect(buildLogFilter(filter)).toBe('project:="default"')
    expect(
      buildLogFilter({
        ...filter,
        projectRef: 'abcdefghijklmnopqrst',
        services: ['kong', 'db', 'bad name"'],
        levels: ['error', 'nonsense'],
        search: 'timed "out" | delete',
        before: '2026-12-27T00:30:00.123456789Z',
      })
    ).toBe(
      'project:="abcdefghijklmnopqrst" _time:<2026-12-27T00:30:00.123456789Z service:in("kong","db") level:in("error") ~"(?i)timed" ~"(?i)\\"out\\"" ~"(?i)\\\\|" ~"(?i)delete"'
    )
  })

  it('refuses a project or a time that could change the query', async () => {
    const { buildLogFilter } = await import('./log-store')
    expect(() => buildLogFilter({ ...filter, projectRef: 'default" or project:="other' })).toThrow()
    expect(() => buildLogFilter({ ...filter, before: 'now | delete' })).toThrow()
  })

  it('returns the lines of the store, newest first, without its internal fields', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        [
          JSON.stringify({
            _time: '2026-12-27T00:59:00.000000002Z',
            _msg: 'GET /rest/v1/todos 500',
            _stream: '{project="default",service="kong"}',
            _stream_id: 'abc',
            project: 'default',
            service: 'kong',
            level: 'error',
            status: '500',
          }),
          '',
        ].join('\n')
      )
    )
    vi.stubGlobal('fetch', fetchMock)
    const { queryLogs } = await import('./log-store')

    const lines = await queryLogs({ ...filter, levels: ['error'] }, 50)

    expect(lines).toEqual([
      {
        id: 'abc-2026-12-27T00:59:00.000000002Z',
        time: '2026-12-27T00:59:00.000000002Z',
        message: 'GET /rest/v1/todos 500',
        service: 'kong',
        level: 'error',
        fields: { status: '500' },
      },
    ])
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://logs:9428/select/logsql/query')
    const sent = new URLSearchParams(init.body)
    expect(sent.get('query')).toBe(
      'project:="default" level:in("error") | sort by (_time desc) | limit 50'
    )
    expect(sent.get('start')).toBe(filter.from)
    expect(sent.get('end')).toBe(filter.to)
  })

  it('fills the chart with empty bars and counts errors and warnings apart', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          hits: [
            { fields: { level: 'error' }, timestamps: ['2026-12-27T00:01:00Z'], values: [2] },
            { fields: { level: 'info' }, timestamps: ['2026-12-27T00:01:00Z'], values: [5] },
            { fields: { level: 'warn' }, timestamps: ['2026-12-27T00:02:00Z'], values: [1] },
          ],
        })
      )
    )
    const { queryLogChart } = await import('./log-store')

    const { step, buckets } = await queryLogChart(filter)

    expect(step).toBe(60)
    expect(buckets).toHaveLength(60)
    expect(buckets[1]).toEqual({
      time: '2026-12-27T00:01:00.000Z',
      total: 7,
      errors: 2,
      warnings: 0,
    })
    expect(buckets[2]).toMatchObject({ total: 1, warnings: 1 })
    expect(buckets[3].total).toBe(0)
  })

  it('says plainly when the server has no log service or it does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')))
    let store = await import('./log-store')
    await expect(store.queryLogs(filter)).rejects.toThrow(store.LOGS_NOT_ANSWERING)
    expect(await store.logsStatus()).toMatchObject({ available: false, retentionDays: 7 })

    vi.resetModules()
    vi.stubEnv('SOCKET_LOGS_URL', '')
    vi.stubEnv('SOCKET_LOG_RETENTION_DAYS', '30')
    store = await import('./log-store')
    await expect(store.queryLogs(filter)).rejects.toBeInstanceOf(store.LogsNotAvailableError)
    expect(await store.logsStatus()).toEqual({
      available: false,
      collecting: true,
      retentionDays: 30,
      reason: store.LOGS_NOT_SET_UP,
    })
  })

  it('reads a request: the project comes from the address, and periods are bounded', async () => {
    const { readLogFilter } = await import('./log-store-request')
    expect(
      readLogFilter({
        ref: 'default',
        service: 'kong, db',
        level: 'error',
        search: 'x',
        from: filter.from,
        to: filter.to,
      })
    ).toEqual({
      projectRef: 'default',
      services: ['kong', 'db'],
      levels: ['error'],
      search: 'x',
      from: filter.from,
      to: filter.to,
      before: undefined,
    })
    expect(() => readLogFilter({ ref: 'default', from: filter.to, to: filter.from })).toThrow()
    expect(() =>
      readLogFilter({ ref: 'default', from: '2026-01-01T00:00:00Z', to: filter.to })
    ).toThrow('31 days')
    expect(() => readLogFilter({})).toThrow()
  })

  it('maps the log kinds of MCP clients to services', async () => {
    const { mcpLogServices } = await import('./log-store')
    expect(mcpLogServices('api')).toEqual(['kong', 'rest'])
    expect(mcpLogServices('postgres')).toEqual(['db'])
    expect(mcpLogServices('edge-function')).toEqual([])
  })

  it('masks addresses and e-mails for a member who may not see them', async () => {
    const { maskPersonal } = await import('./log-store')
    const line = {
      id: '1',
      time: '2026-12-28T00:00:00.000Z',
      service: 'db',
      level: 'info' as const,
      message:
        'connection authorized: user=app database=postgres host=203.0.113.5 from jo@example.com and ::ffff:198.51.100.9',
      fields: { host: '203.0.113.5', client: '2001:db8::5' },
    }
    const masked = maskPersonal(line)
    expect(masked.message).not.toContain('203.0.113.5')
    expect(masked.message).not.toContain('jo@example.com')
    expect(masked.message).toContain('203.0.x.x')
    expect(masked.message).toContain('j***@example.com')
    expect(masked.message).not.toContain('198.51.100.9')
    expect(masked.fields.host).toBe('203.0.x.x')
    expect(masked.fields.client).toBe('[address]')
    // A clock time (single colons) is left alone.
    expect(maskPersonal({ ...line, message: 'at 00:00:00.123 session time' }).message).toContain(
      '00:00:00.123'
    )
  })
})
