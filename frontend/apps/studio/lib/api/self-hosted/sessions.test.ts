import { beforeEach, describe, expect, it, vi } from 'vitest'

import { stopSession, topBlocker } from './sessions'

const sql = vi.hoisted(() => vi.fn())
vi.mock('./query', () => ({ executeQuery: sql }))

const session = { pid: 42, startedAt: '1782549000.123456', queryStartedAt: '1782549010.5' }
const found = (row?: object) => sql.mockResolvedValue({ data: row ? [row] : [] })
beforeEach(() => void sql.mockReset())

describe('stopping a session', () => {
  it('names the session and the query, not only the number', async () => {
    found({ stoppable: true, running: true, stopped: true })
    expect(await stopSession({ ...session, how: 'query' })).toEqual({ stopped: true })
    expect(sql.mock.calls[0][0].parameters).toEqual([42, '1782549000.123456', 'query', '1782549010.5'])
  })

  it.each([
    [undefined, /session has ended/],
    [{ stoppable: false, running: true, stopped: false }, /belongs to Socket/],
    [{ stoppable: true, running: false, stopped: false }, /query has ended/],
    [{ stoppable: true, running: true, stopped: false }, /could not stop/],
  ])('says why it did not: %o', async (row, message) => {
    found(row)
    await expect(stopSession({ ...session, how: 'query' })).rejects.toThrow(message)
  })

  it.each([{}, { ...session }, { ...session, how: 'all' }, { ...session, how: 'session', pid: '1; x' }, { ...session, how: 'session', startedAt: 'now' }])(
    'refuses %o',
    async (input) => {
      await expect(stopSession(input)).rejects.toThrow(/Say w/)
      expect(sql).not.toHaveBeenCalled()
    }
  )
})

it('finds the session that most others wait for', () => {
  const list = [1, 2, 3, 4].map((pid) => ({ pid, blockedBy: [null, 1, 1, 2][pid - 1] }))
  expect(topBlocker(list)).toBe('PID 1')
  expect(topBlocker(list.slice(0, 1))).toBe('-')
})
