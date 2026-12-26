import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const options = { name: 'logs.all', projectRef: 'default', params: { sql: 'select 1' } }

describe('retrieveAnalyticsData', () => {
  beforeEach(() => vi.resetModules())
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it.each([
    ['no log service address', '', 'token'],
    ['no log service token', 'http://analytics:4000', ''],
  ])(
    'says that logs are not available with %s, without calling anything',
    async (_, url, token) => {
      vi.stubEnv('LOGFLARE_URL', url)
      vi.stubEnv('LOGFLARE_PRIVATE_ACCESS_TOKEN', token)
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      const { retrieveAnalyticsData, LogsNotAvailableError } = await import('./logs')

      const { data, error } = await retrieveAnalyticsData(options)

      expect(data).toBeUndefined()
      expect(error).toBeInstanceOf(LogsNotAvailableError)
      expect(error?.message).toMatch(/^Logs are not available on this server/)
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it('asks the log service when one is set up', async () => {
    vi.stubEnv('LOGFLARE_URL', 'http://analytics:4000')
    vi.stubEnv('LOGFLARE_PRIVATE_ACCESS_TOKEN', 'token')
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ result: [{ id: 1 }] }))
    vi.stubGlobal('fetch', fetchMock)
    const { retrieveAnalyticsData } = await import('./logs')

    const { data, error } = await retrieveAnalyticsData(options)

    expect(error).toBeUndefined()
    expect(data).toEqual({ result: [{ id: 1 }] })
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      'http://analytics:4000/api/endpoints/query/logs.all'
    )
  })
})
