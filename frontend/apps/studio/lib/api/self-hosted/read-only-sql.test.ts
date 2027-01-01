import { beforeEach, describe, expect, it, vi } from 'vitest'

import { executeReadOnlySql } from './read-only-sql'
import { PgMetaDatabaseError } from './types'

const mocks = vi.hoisted(() => ({
  createReader: vi.fn(),
  executeQuery: vi.fn(),
  assertReadOnlyAccess: vi.fn(),
  ref: 'default',
}))
vi.mock('./management/login-role', async (original) => ({
  ...(await original<typeof import('./management/login-role')>()),
  createReader: mocks.createReader,
}))
vi.mock('./metadata', () => ({ getProjectStack: vi.fn(), getSocketProjects: vi.fn() }))
vi.mock('./query', () => ({ executeQuery: mocks.executeQuery }))
vi.mock('./read-only-access', () => ({ assertReadOnlyAccess: mocks.assertReadOnlyAccess }))
vi.mock('./project-stack', async (original) => ({
  ...(await original<typeof import('./project-stack')>()),
  currentStack: () => ({ ref: mocks.ref }),
}))

const refused = new PgMetaDatabaseError('password authentication failed', '28P01', 400, '')

describe('SQL that only reads', () => {
  let made = 0
  beforeEach(() => {
    vi.useRealTimers()
    ;(globalThis as any).__socketReaders.clear()
    made = 0
    mocks.ref = 'default'
    mocks.assertReadOnlyAccess.mockReset().mockResolvedValue(undefined)
    mocks.createReader.mockReset().mockImplementation(async () => {
      made += 1
      return { role: `login_${made}`, password: `password_${made}` }
    })
    mocks.executeQuery.mockReset().mockResolvedValue({ data: [{ id: 1 }], error: undefined })
  })
  const ask = (caller: Parameters<typeof executeReadOnlySql>[0]['caller'] = { token: 1 }) =>
    executeReadOnlySql({ query: 'select 1; select 2', parameters: undefined, caller })
  const usedLogins = () => mocks.executeQuery.mock.calls.map(([{ login }]) => login)

  it('runs as a login of its own, never as the one of Socket', async () => {
    expect((await ask()).data).toEqual([{ id: 1 }])
    expect(mocks.executeQuery).toHaveBeenCalledWith({
      query: 'select 1; select 2',
      parameters: undefined,
      login: 'login_1',
      password: 'password_1',
    })
  })

  it('makes one login for each caller and project, also for many at once', async () => {
    await Promise.all([ask(), ask(), ask()])
    await ask({ token: 2 })
    await ask({ app: 1 })
    await ask('key')
    mocks.ref = 'shop'
    await ask()
    expect(mocks.createReader).toHaveBeenCalledTimes(5)
  })

  it('takes a new login long before the old one ends', async () => {
    vi.useFakeTimers()
    await ask()
    vi.advanceTimersByTime(29 * 60_000)
    await ask()
    vi.advanceTimersByTime(2 * 60_000)
    await ask()
    expect(usedLogins()).toEqual(['login_1', 'login_1', 'login_2'])
  })

  it('makes a new login when the database does not know the old one, once', async () => {
    await ask()
    mocks.executeQuery.mockResolvedValueOnce({ data: undefined, error: refused })
    expect((await ask()).error).toBeUndefined()
    expect(usedLogins()).toEqual(['login_1', 'login_1', 'login_2'])

    mocks.executeQuery.mockResolvedValue({ data: undefined, error: refused })
    expect((await ask()).error).toBe(refused)
    expect(mocks.createReader).toHaveBeenCalledTimes(3)
  })

  it('does not run SQL twice for an error of its own', async () => {
    const error = new PgMetaDatabaseError('syntax error', '42601', 400, '')
    mocks.executeQuery.mockResolvedValue({ data: undefined, error })
    expect((await ask()).error).toBe(error)
    expect(mocks.executeQuery).toHaveBeenCalledTimes(1)
  })

  it('tells the caller a denied view exposes closed data', async () => {
    mocks.executeQuery.mockResolvedValue({
      data: undefined,
      error: new PgMetaDatabaseError('permission denied for view v_example', '42501', 400, ''),
    })
    expect((await ask()).error?.message).toContain('This view shows columns that are closed')
  })

  it('tells the caller to name open columns when a table read is denied', async () => {
    mocks.executeQuery.mockResolvedValue({
      data: undefined,
      error: new PgMetaDatabaseError('permission denied for table users', '42501', 400, ''),
    })
    const message = (await ask()).error?.message
    expect(message).toContain('name the columns you need')
    expect(message).not.toContain('This view shows columns')
  })

  it('tries again next time when no login could be made', async () => {
    mocks.createReader.mockRejectedValueOnce(new Error('no'))
    expect((await ask()).error?.message).toBe('no')
    expect((await ask()).data).toEqual([{ id: 1 }])
  })

  it('runs nothing while a setting of the database holds a secret', async () => {
    mocks.assertReadOnlyAccess.mockRejectedValue(new Error('off'))
    await expect(ask()).rejects.toThrow('off')
    expect(mocks.createReader).not.toHaveBeenCalled()
  })
})
