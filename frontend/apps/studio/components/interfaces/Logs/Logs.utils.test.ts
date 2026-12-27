import { describe, expect, it } from 'vitest'

import { barHeights, linesAsText, logsUrl, periodsWithin, serviceLabel } from './Logs.utils'

describe('Logs.utils', () => {
  it('offers periods up to the one that reaches the oldest line kept', () => {
    expect(periodsWithin(7)).toEqual(['15m', '1h', '3h', '24h', '3d', '7d'])
    expect(periodsWithin(1)).toEqual(['15m', '1h', '3h', '24h'])
    expect(periodsWithin(14)).toEqual(['15m', '1h', '3h', '24h', '3d', '7d', '30d'])
  })

  it('builds the address of a request and leaves empty filters out', () => {
    const base = { from: '2026-12-27T00:00:00.000Z', to: '2026-12-27T01:00:00.000Z' }
    expect(logsUrl('default', 'chart', { ...base, services: [], levels: [], search: ' ' })).toBe(
      '/api/platform/projects/default/logs/chart?from=2026-12-27T00%3A00%3A00.000Z&to=2026-12-27T01%3A00%3A00.000Z'
    )
    const url = logsUrl('default', 'lines', {
      ...base,
      services: ['kong', 'db'],
      levels: ['error'],
      search: 'timed out',
      before: '2026-12-27T00:30:00.1Z',
      limit: 100,
    })
    const params = new URL(url, 'http://x').searchParams
    expect(url.startsWith('/api/platform/projects/default/logs?')).toBe(true)
    expect(Object.fromEntries(params)).toMatchObject({
      service: 'kong,db',
      level: 'error',
      search: 'timed out',
      before: '2026-12-27T00:30:00.1Z',
      limit: '100',
    })
  })

  it('keeps a bar with one line visible beside a bar with thousands', () => {
    const bars = barHeights([
      { time: 'a', total: 5000, errors: 500, warnings: 0 },
      { time: 'b', total: 1, errors: 1, warnings: 0 },
      { time: 'c', total: 0, errors: 0, warnings: 0 },
    ])
    expect(bars.map((bar) => bar.height)).toEqual([100, 4, 0])
    expect(bars[0].errorShare).toBe(10)
    expect(bars[1].errorShare).toBe(100)
  })

  it('names services in plain words and falls back to the container name', () => {
    expect(serviceLabel('kong')).toBe('API gateway')
    expect(serviceLabel('something-new')).toBe('something-new')
  })

  it('copies lines as plain text', () => {
    expect(
      linesAsText([
        { id: '1', time: 't1', service: 'db', level: 'error', message: 'boom', fields: {} },
      ])
    ).toBe('t1 db ERROR boom')
  })
})

describe('destinationState', () => {
  it('says the most important thing about a destination', async () => {
    const { destinationState } = await import('./Logs.utils')
    const base = { enabled: true, lastError: null, linesSent: 0 }
    expect(destinationState(base).tone).toBe('waiting')
    expect(destinationState({ ...base, linesSent: 5 }).label).toBe('Sending')
    expect(destinationState({ ...base, lastError: 'answered 401' }).tone).toBe('failing')
    expect(destinationState({ ...base, enabled: false, lastError: 'x' }).label).toBe('Paused')
  })
})
