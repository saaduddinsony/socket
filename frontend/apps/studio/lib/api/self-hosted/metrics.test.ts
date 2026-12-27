import { describe, expect, it, vi } from 'vitest'

import {
  parseAllKongMetrics,
  parseCpu,
  parseDiskIo,
  parseKongMetrics,
  parseMemory,
  sampleOfProject,
  toMetrics,
} from './metrics'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))

const kong = `# TYPE kong_http_status counter
kong_http_status{service="rest-v1",route="rest-v1-route",code="200"} 5
kong_http_status{service="rest-v1",route="rest-v1-route",code="401"} 2
kong_http_status{service="auth-v1-admin",route="r",code="500"} 1
kong_http_status{service="dashboard",route="dashboard-all",code="200"} 99
kong_latency_sum{service="rest-v1",route="rest-v1-route",type="request"} 70
kong_latency_sum{service="rest-v1",route="rest-v1-route",type="upstream"} 60
kong_latency_count{service="rest-v1",route="rest-v1-route",type="request"} 7
kong_latency_sum{service="realtime-v1-ws",route="r",type="request"} 9000000
kong_bandwidth{service="rest-v1",route="rest-v1-route",type="egress"} 1.5e3
`

describe('reading measurements', () => {
  it('adds up the counters of Kong per service and ignores Studio itself', () => {
    const { rest, auth, realtime, ...others } = parseKongMetrics(kong)
    expect(rest).toEqual({
      requests: 7,
      clientErrors: 2,
      serverErrors: 0,
      latencyMsSum: 70,
      latencyCount: 7,
      bytesIn: 0,
      bytesOut: 1500,
    })
    expect(auth).toMatchObject({ requests: 1, serverErrors: 1 })
    expect(realtime?.latencyMsSum).toBe(0)
    expect(others).toEqual({})
  })

  it('reads the files of the Linux kernel', () => {
    expect(parseCpu('cpu  10 1 5 100 2 1 1 1 0 0\ncpu0 1 1 1 1')).toEqual({
      user: 11,
      system: 8,
      iowait: 2,
      idle: 100,
    })
    expect(parseMemory('MemTotal: 8 kB\nMemFree: 1 kB\nMemAvailable: 4 kB\n')).toMatchObject({
      total: 8192,
      available: 4096,
      swapTotal: 0,
    })
    const disks = ' 8 0 sda 1 0 10 0 1 0 20 0 0 300 0\n 8 1 sda1 1 0 10 0 1 0 20 0 0 300 0'
    expect(parseDiskIo(disks, ['sda'])).toEqual({
      readBytes: 5120,
      writtenBytes: 10240,
      busyMs: { sda: 300 },
    })
  })

  it('leaves out what it cannot read', () => {
    expect(parseCpu('')).toBeUndefined()
    expect(parseMemory('')).toBeUndefined()
    expect(parseDiskIo('', ['sda'])).toBeUndefined()
  })
})

describe('toMetrics', () => {
  const api = (requests: number) => ({
    rest: {
      requests,
      clientErrors: 0,
      serverErrors: 0,
      latencyMsSum: requests * 10,
      latencyCount: requests,
      bytesIn: 0,
      bytesOut: 0,
    },
  })
  const get = (...counts: number[]) =>
    toMetrics(
      counts.map((count, i) => ({
        at: i * 60_000,
        sample: { api: api(count) },
      })),
      0,
      60_000
    ).points.map((point) => point.api?.rest)

  it('shows what happened between two samples', () => {
    expect(get(5, 8, 8)).toMatchObject([
      { requests: 3, averageMs: 10 },
      { requests: 0, averageMs: null },
    ])
  })

  it('does not go below zero when Kong restarts', () => {
    expect(get(100, 4)).toMatchObject([{ requests: 4 }])
  })

  it('does not turn missing measurements into zeros', () => {
    const samples = [
      { at: 0, sample: {} },
      { at: 60_000, sample: { api: api(3) } },
    ]
    expect(toMetrics(samples, 0, 1).points).toEqual([{ at: '1970-01-01T00:01:00.000Z' }])
  })
})

describe('the numbers of a project with its own stack', () => {
  const text = `${kong}kong_http_status{service="p-abcdefghijklmnopqrst-rest",route="r",code="200"} 3
kong_http_status{service="p-abcdefghijklmnopqrst-auth-verify",route="r",code="404"} 1
kong_http_status{service="p-abcdefghijklmnopqrst-ai",route="r",code="200"} 4
kong_http_status{service="p-abcdefghijklmnopqrst-ai-health",route="r",code="200"} 2
kong_latency_sum{service="p-abcdefghijklmnopqrst-realtime-ws",route="r",type="request"} 9000000
kong_http_status{service="p-zyxwvutsrqponmlkjihg-rest",route="r",code="500"} 8
`

  it('keeps the requests of every project apart, and out of the default project', () => {
    const { api, projects } = parseAllKongMetrics(text)
    expect(api).toEqual(parseKongMetrics(kong))
    expect(Object.keys(projects).sort()).toEqual(['abcdefghijklmnopqrst', 'zyxwvutsrqponmlkjihg'])
    const mine = projects.abcdefghijklmnopqrst
    expect(mine.rest).toMatchObject({ requests: 3, clientErrors: 0 })
    expect(mine.auth).toMatchObject({ requests: 1, clientErrors: 1 })
    expect(mine.ai).toMatchObject({ requests: 6 })
    expect(mine.realtime?.latencyMsSum).toBe(0)
    expect(projects.zyxwvutsrqponmlkjihg.rest).toMatchObject({ requests: 8, serverErrors: 8 })
  })

  it('shows a project the server with its own database and requests, never another one', () => {
    const database = { sizeBytes: 1, walBytes: 2, connections: 3, maxConnections: 4 }
    const sample = {
      disk: { size: 10, used: 5 },
      database: { ...database, sizeBytes: 999 },
      api: parseKongMetrics(kong),
      projects: {
        abcdefghijklmnopqrst: { database, api: {} },
        zyxwvutsrqponmlkjihg: { database: { ...database, sizeBytes: 777 }, api: {} },
      },
    }
    expect(sampleOfProject(sample, 'abcdefghijklmnopqrst')).toEqual({
      disk: { size: 10, used: 5 },
      database,
      api: {},
    })
    // A project that was not measured gets nothing rather than the default project's numbers
    const unknown = sampleOfProject(sample, 'nobody')
    expect(unknown.database).toBeUndefined()
    expect(unknown.api).toBeUndefined()
  })
})
