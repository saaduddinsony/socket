import { afterEach, describe, expect, it, vi } from 'vitest'

import { getAuthVersion, isAtLeast } from './auth-version'

vi.mock('./project-stack', () => ({
  currentStack: () => ({
    kind: 'stack',
    apiUrl: 'http://kong:8000/projects/shop',
    serviceKey: 'k',
  }),
}))

const answer = (body: unknown, status = 200) =>
  vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify(body), { status }) as Response)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('comparing Auth versions', () => {
  it('accepts the needed version and newer ones', () => {
    expect(isAtLeast('v2.200.0', '2.200.0')).toBe(true)
    expect(isAtLeast('2.201.3', '2.200.0')).toBe(true)
    expect(isAtLeast('v3.0.0', '2.200.0')).toBe(true)
    expect(isAtLeast('v2.200.0-rc.1', '2.200.0')).toBe(true)
  })

  it('refuses older and unreadable versions', () => {
    expect(isAtLeast('v2.184.0', '2.200.0')).toBe(false)
    expect(isAtLeast('v2.99.9', '2.200.0')).toBe(false)
    expect(isAtLeast('', '2.200.0')).toBe(false)
    expect(isAtLeast(null, '2.200.0')).toBe(false)
    expect(isAtLeast('latest', '2.200.0')).toBe(false)
  })
})

describe('asking a project for its Auth version', () => {
  it("asks the project's own Auth service", async () => {
    const fetch = answer({ version: 'v2.200.0', name: 'GoTrue' })
    expect(await getAuthVersion()).toEqual({
      version: 'v2.200.0',
      needed: '2.200.0',
      newerSignIn: true,
    })
    expect(fetch.mock.calls[0][0]).toBe('http://kong:8000/projects/shop/auth/v1/health')
  })

  it('says an older project lacks the newer options', async () => {
    answer({ version: 'v2.184.0' })
    expect((await getAuthVersion()).newerSignIn).toBe(false)
  })

  it('does not offer them when Auth does not answer', async () => {
    answer({ message: 'no' }, 502)
    expect(await getAuthVersion()).toMatchObject({ version: null, newerSignIn: false })
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'))
    expect(await getAuthVersion()).toMatchObject({ version: null, newerSignIn: false })
  })

  it('does not pass on a version that is not one', async () => {
    answer({ version: '<b>x</b>' })
    expect((await getAuthVersion()).version).toBeNull()
  })
})
