import { describe, expect, it } from 'vitest'

import { NOT_MEASURED, summarizeRequests } from './requestSummary'
import type { ApiServiceMetrics, Metrics } from '@/lib/api/self-hosted/metrics.types'

const service = (requests: number, clientErrors = 0, serverErrors = 0): ApiServiceMetrics => ({
  requests,
  clientErrors,
  serverErrors,
  averageMs: requests > 0 ? 10 : null,
  bytesIn: 0,
  bytesOut: 0,
})

const metrics = (points: Metrics['points']): Metrics => ({ from: '', to: '', points })

describe('summarizeRequests', () => {
  it('shows a dash, never a zero or a rate, when nothing was measured', () => {
    for (const nothing of [undefined, null, metrics([]), metrics([{ at: 'a' }])]) {
      const summary = summarizeRequests(nothing)
      expect(summary.totalRequests).toBe(NOT_MEASURED)
      expect(summary.successRate).toBe(NOT_MEASURED)
      expect(summary.gateway).toEqual({
        requests: NOT_MEASURED,
        warnings: NOT_MEASURED,
        errors: NOT_MEASURED,
      })
    }
  })

  it('adds requests up over time and over services', () => {
    const summary = summarizeRequests(
      metrics([
        { at: 'a', api: { rest: service(90, 5, 1), storage: service(10, 0, 4) } },
        { at: 'b', api: { rest: service(100), auth: service(0) } },
      ])
    )

    expect(summary.totalRequests).toBe('200')
    // 200 requests, 5 rejected and 5 failed
    expect(summary.successRate).toBe('95.0%')
    expect(summary.gateway).toEqual({ requests: '200', warnings: '5', errors: '5' })
    expect(summary.dataApi).toEqual({ requests: '190', warnings: '5', errors: '1' })
    expect(summary.storage).toEqual({ requests: '10', warnings: '0', errors: '4' })
  })

  it('keeps a service that was never counted apart from one with no requests', () => {
    const summary = summarizeRequests(metrics([{ at: 'a', api: { rest: service(0) } }]))

    expect(summary.dataApi.requests).toBe('0')
    expect(summary.realtime.requests).toBe(NOT_MEASURED)
    expect(summary.totalRequests).toBe('0')
    expect(summary.successRate).toBe(NOT_MEASURED)
  })
})
