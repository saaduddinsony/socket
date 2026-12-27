import { describe, expect, it } from 'vitest'

import { dailyStats, readAttribute } from './daily-stats'
import type { MetricPoint } from './metrics.types'

const service = (requests: number) => ({ requests, bytesIn: requests * 2, bytesOut: requests * 10 })
const at = (time: string, rest: number, auth = 0) =>
  ({ at: time, api: { rest: service(rest), auth: service(auth) } }) as unknown as MetricPoint

const points = [
  at('2026-12-24T23:59:00Z', 1),
  at('2026-12-25T00:00:00Z', 2, 1),
  at('2026-12-25T18:00:00Z', 3),
  at('2026-12-26T09:00:00Z', 4),
]

describe('figures per day', () => {
  it('adds up the samples of each day, first and last day included', () => {
    expect(dailyStats(points, 'total_requests', '2026-12-25', '2026-12-26')).toEqual({
      data: [
        { period_start: '2026-12-25', total_requests: 6 },
        { period_start: '2026-12-26', total_requests: 4 },
      ],
      format: '',
      total: 10,
      yAxisLimit: 6,
      hasNoData: false,
    })
  })

  it('tells services and directions apart', () => {
    expect(dailyStats(points, 'total_auth_egress', '2026-12-25', '2026-12-25')).toMatchObject({
      total: 10,
      format: 'bytes',
    })
  })

  it('has nothing to show for what Socket does not measure', () => {
    expect(readAttribute('total_moons')).toBeUndefined()
    expect(dailyStats(points, 'total_moons', '2026-12-25', '2026-12-26').hasNoData).toBe(true)
  })
})
