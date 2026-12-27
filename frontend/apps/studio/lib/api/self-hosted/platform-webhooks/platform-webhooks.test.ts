import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { emitPlatformEvent, outcome, RETRY_AFTER } from './deliver'
import { EVENT_TYPES, eventBody, newSigningSecret, projectData, signMessage } from './events'
import { checkEndpointUrl, headerProblem, sendMessage } from './send'
import { checkEndpointInput, openHeaders } from './store'
import { mswServer } from '@/tests/lib/msw'

const executeQuery = vi.hoisted(() => vi.fn())
vi.mock('../query', () => ({ executeQuery }))

describe('webhook messages', () => {
  it('signs as the Standard Webhooks specification says', () => {
    // The example of the specification's own test suite
    expect(
      signMessage(
        'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        1614265330,
        '{"test": 2432232314}'
      )
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
    expect(newSigningSecret()).toMatch(/^whsec_[A-Za-z0-9+/]{32}$/)
  })

  it('never carries the keys of a project', () => {
    const data = projectData({
      ref: 'abcdefghij',
      slug: 'shop',
      name: 'Shop',
      organization_id: 1,
      anon_key: 'a-key',
      service_role_key: 'a-key',
      jwt_secret: 'a-key',
      db_password: 'a-key',
    } as Parameters<typeof projectData>[0])
    expect(data).toEqual({
      ref: 'shop',
      internal_ref: 'abcdefghij',
      name: 'Shop',
      organization_id: 1,
    })
    expect(JSON.parse(eventBody('project.updated', data, new Date(0)))).toEqual({
      type: 'project.updated',
      timestamp: '1970-01-01T00:00:00.000Z',
      data,
    })
  })
})

describe('webhook endpoints', () => {
  beforeEach(() => vi.stubEnv('AUTH_JWT_SECRET', 'a-secret-for-tests'))
  afterEach(() => vi.unstubAllEnvs())
  const url = 'https://api.example.com/hook'

  it.each([
    'http://127.0.0.1/hook',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/hook',
    'http://2130706433/',
    'http://db:5432/',
    'ftp://example.com/',
    'https://user:pass@example.com/',
    'nonsense',
  ])('does not take the address %s', (address) => {
    expect(() => checkEndpointUrl(address)).toThrow()
  })

  it('takes a private address when the server allows it', () => {
    vi.stubEnv('SOCKET_WEBHOOKS_ALLOW_PRIVATE', 'true')
    expect(checkEndpointUrl('http://n8n:5678/hook').hostname).toBe('n8n')
  })

  it('keeps custom headers sealed and refuses the ones Socket sets', () => {
    const input = checkEndpointInput('project', {
      url,
      eventTypes: ['project.updated', 'project.updated'],
      customHeaders: [
        { key: 'X-Token', value: 'secret-value' },
        { key: '', value: '' },
      ],
    })
    expect(input.eventTypes).toEqual(['project.updated'])
    expect(input.customHeaders).not.toContain('secret-value')
    expect(openHeaders(input.customHeaders, input.url)).toEqual([
      { key: 'X-Token', value: 'secret-value' },
    ])
    for (const name of ['Host', 'webhook-signature', 'Content-Length', 'bad name', 'a\r\nb']) {
      expect(headerProblem(name, 'x')).not.toBeNull()
    }
    expect(headerProblem('X-Token', 'a\r\nHost: b')).not.toBeNull()
  })

  it('knows which events belong to a project and which to an organization', () => {
    const wants = (scope: 'project' | 'organization', type: string) => () =>
      checkEndpointInput(scope, { url, eventTypes: [type] })
    expect(wants('project', 'project.created')).toThrow('no event')
    expect(wants('project', 'organization.updated')).toThrow('no event')
    expect(wants('organization', 'project.created')).not.toThrow()
    expect(() => checkEndpointInput('project', { url, eventTypes: [] })).toThrow('at least one')
    expect(EVENT_TYPES.organization).toEqual(expect.arrayContaining([...EVENT_TYPES.project]))
  })
})

describe('sending', () => {
  let server: http.Server
  let address: string
  let answer: http.RequestListener
  // These go to a real server on this machine, which the mock server would refuse
  beforeAll(() => mswServer.close())
  afterAll(() => mswServer.listen({ onUnhandledRequest: 'error' }))
  beforeEach(async () => {
    vi.stubEnv('SOCKET_WEBHOOKS_ALLOW_PRIVATE', 'true')
    server = http.createServer((req, res) => answer(req, res))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const send = (options = {}) => sendMessage({ url: address, body: '{}', headers: {} }, options)

  it('takes any 2xx as received and keeps the start of a long answer', async () => {
    answer = (_req, res) => {
      res.statusCode = 202
      res.end('x'.repeat(10_000))
    }
    const result = await send()
    expect(result).toMatchObject({ ok: true, status: 202 })
    expect(result.body).toHaveLength(4096)
  })

  it('does not follow a redirect', async () => {
    let requests = 0
    answer = (_req, res) => {
      requests++
      res.writeHead(307, { location: address })
      res.end()
    }
    expect(await send()).toMatchObject({ ok: false, status: 307 })
    expect(requests).toBe(1)
  })

  it('gives up on an endpoint that does not answer', async () => {
    answer = () => {}
    expect((await send({ timeoutMs: 100 })).error).toContain('did not answer')
  })

  it('does not reach a name that points into the private network', async () => {
    vi.stubEnv('SOCKET_WEBHOOKS_ALLOW_PRIVATE', '')
    const result = await sendMessage(
      { url: 'http://rebind.example.com/', body: '{}', headers: {} },
      { resolver: async () => [{ address: '10.0.0.5', family: 4 }] }
    )
    expect(result).toEqual({ ok: false, error: 'It points at a private network' })
  })
})

describe('retries', () => {
  it('tries again with growing pauses, and stops', () => {
    expect(outcome(1, { ok: true, status: 200 }).status).toBe('success')
    expect(RETRY_AFTER.map((_, i) => outcome(i + 1, { ok: false }).retryIn)).toEqual(RETRY_AFTER)
    expect(outcome(RETRY_AFTER.length + 1, { ok: false }).status).toBe('failure')
  })

  it('turns off an endpoint that says it is gone', () => {
    expect(outcome(1, { ok: false, status: 410 })).toMatchObject({
      status: 'failure',
      turnOff: true,
    })
  })

  it('does not fail the action an event is about', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    executeQuery.mockResolvedValue({ data: undefined, error: new Error('database is away') })
    await expect(
      emitPlatformEvent({ type: 'project.updated', organizationIds: [1], data: {} })
    ).resolves.toBeUndefined()
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })
})
