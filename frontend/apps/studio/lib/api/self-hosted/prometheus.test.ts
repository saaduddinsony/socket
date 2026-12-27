import { describe, expect, it } from 'vitest'

import { toPrometheus } from './prometheus'

describe('toPrometheus', () => {
  it('writes the measurements in the format Prometheus reads', () => {
    const text = toPrometheus(
      {
        cpu: { user: 1050, system: 200, iowait: 5, idle: 90000 },
        memory: {
          total: 8_000_000_000,
          available: 5_000_000_000,
          free: 1,
          swapTotal: 0,
          swapFree: 0,
          committed: 1,
          commitLimit: 1,
        },
        disk: { size: 100, used: 40 },
        database: { sizeBytes: 123, walBytes: 4, connections: 7, maxConnections: 100 },
        api: {
          rest: {
            requests: 10,
            clientErrors: 2,
            serverErrors: 1,
            latencyMsSum: 1500,
            latencyCount: 10,
            bytesIn: 5,
            bytesOut: 6,
          },
        },
      },
      '0.10.0'
    )
    expect(text).toContain('# TYPE socket_cpu_seconds_total counter\n')
    expect(text).toContain('socket_cpu_seconds_total{mode="user"} 10.5\n')
    expect(text).toContain('socket_info{version="0.10.0"} 1\n')
    expect(text).toContain('socket_memory_available_bytes 5000000000\n')
    expect(text).toContain('socket_database_connections 7\n')
    expect(text).toContain('socket_api_requests_total{service="rest"} 10\n')
    expect(text).toContain('socket_api_request_duration_seconds_sum{service="rest"} 1.5\n')
    expect(text.endsWith('\n')).toBe(true)
    // Every line is a comment or `name{labels} number`
    for (const line of text.trim().split('\n')) {
      expect(line).toMatch(/^(# (HELP|TYPE) \w+ .+|\w+(\{[^}]*\})? -?[\d.e+]+)$/)
    }
  })

  it('leaves out what could not be measured instead of reporting 0', () => {
    const text = toPrometheus({}, '0.10.0')
    expect(text).toBe(
      '# HELP socket_info The Socket release this server runs.\n# TYPE socket_info gauge\nsocket_info{version="0.10.0"} 1\n'
    )
  })
})
