import { describe, expect, it, vi } from 'vitest'

vi.mock('../metadata', () => ({
  InvalidOrganizationSlugError: class extends Error {},
  OrganizationSlugTakenError: class extends Error {},
}))
vi.mock('../team/accounts', () => ({}))

import { LimitError, NO_LIMITS, readLimits } from '../organization-limits'
import { assertOperator, operatorRequest } from './api'
import { wantedDoor } from './tick'
import { countBetween } from './usage'

describe('limits from outside', () => {
  it('keeps what is left out and takes null as no limit', () => {
    const before = { ...NO_LIMITS, projects: 3, cpus: 2 }
    expect(readLimits({ cpus: null, members: 5 }, before)).toEqual({ ...NO_LIMITS, projects: 3, members: 5 })
    expect(readLimits(undefined, before)).toBe(before)
  })

  it('refuses names and values that it does not know', () => {
    for (const limits of [{ disk: 1 }, { projects: 1.5 }, { projects: '3' }, { memoryMb: 10 }, { cpus: NaN }, { members: 0 }, [], 'x', { __proto__x: 1 }]) {
      expect(() => readLimits(limits), JSON.stringify(limits)).toThrow(LimitError)
    }
  })
})

describe('the door of a database', () => {
  it('closes above the limit, opens with room to spare, and is always open without a limit', () => {
    const mb = (size: number) => size * 1024 * 1024
    expect([mb(101), mb(100), mb(96), mb(94)].map((size) => wantedDoor(size, 100))).toEqual(['closed', 'as it is', 'as it is', 'open'])
    expect(wantedDoor(mb(5000), null)).toBe('open')
  })
})

describe('what was used', () => {
  const counters = (requests: number, bytesIn = 0, bytesOut = 0) =>
    ({ requests, bytesIn, bytesOut, clientErrors: 0, serverErrors: 0, latencyCount: 0, latencyMsSum: 0 }) as any

  it('adds up what went through since the last look, also when the gateway started again', () => {
    const database = { sizeBytes: 7, walBytes: 0, connections: 1, maxConnections: 9 }
    const before: any = { projects: { a: { api: { rest: counters(10, 100, 5), auth: counters(50) } }, b: {} } }
    const after: any = {
      projects: {
        a: { database, api: { rest: counters(14, 130, 9), auth: counters(2), storage: counters(3) } },
        b: { database, api: { rest: counters(8) } },
      },
    }
    expect(countBetween(before, after)).toEqual([
      { project: 'a', requests: 4 + 2 + 3, bytes_in: 30, bytes_out: 4, database_bytes: 7 },
      // Nothing to compare with yet
      { project: 'b', requests: 0, bytes_in: 0, bytes_out: 0, database_bytes: 7 },
    ])
    expect(countBetween(undefined, after)[0].requests).toBe(0)
  })
})

describe('the operator API', () => {
  const token = 'a'.repeat(32)
  const status = (work: () => unknown) => {
    try {
      work()
      return 200
    } catch (error: any) {
      return error.status
    }
  }

  it('is not there without a token, and refuses a short or a wrong one', () => {
    expect(status(() => assertOperator(`Bearer ${token}`, ''))).toBe(404)
    expect(status(() => assertOperator('Bearer short', 'short'))).toBe(503)
    expect(status(() => assertOperator(undefined, token))).toBe(401)
    expect(status(() => assertOperator(`Bearer ${token}b`, token))).toBe(401)
    expect(status(() => assertOperator(`Basic ${token}`, token))).toBe(401)
    expect(status(() => assertOperator(`Bearer ${token}`, token))).toBe(200)
  })

  it('has no other addresses', async () => {
    for (const [method, ...parts] of [['GET', 'projects'], ['POST', 'usage'], ['GET', 'organizations', 'a', 'keys'], ['GET', 'organizations', 'a', 'suspend', 'x']]) {
      await expect(operatorRequest(method, parts, {}, {})).rejects.toMatchObject({ status: 404 })
    }
    await expect(operatorRequest('GET', ['usage'], {}, { from: 'x' })).rejects.toMatchObject({ status: 400 })
  })
})
