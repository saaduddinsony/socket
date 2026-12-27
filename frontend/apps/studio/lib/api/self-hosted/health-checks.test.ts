import { describe, expect, it } from 'vitest'

import {
  checksThatRan,
  evaluateChecks,
  type ContainerHealth,
  type HealthInputs,
} from './health-checks'

const NOW = Date.parse('2026-12-27T12:00:00Z')
const GB = 1024 ** 3

const container = (name: string, extra: Partial<ContainerHealth> = {}): ContainerHealth => {
  const stack = /^socket-([a-z]{20})-(.+)$/.exec(name)
  return {
    name,
    project: stack ? stack[1] : 'default',
    service: stack ? stack[2] : name.replace('default-', ''),
    state: 'running',
    health: null,
    exitCode: 0,
    restartCount: 0,
    startedAt: '2026-12-27T00:00:00Z',
    runsOnce: false,
    outOfMemory: false,
    ...extra,
  }
}

const keys = (inputs: HealthInputs) => evaluateChecks(inputs, NOW).map((finding) => finding.key)

describe('health checks', () => {
  it('finds nothing on a healthy server', () => {
    expect(
      evaluateChecks(
        {
          containers: [container('default-db', { health: 'healthy' }), container('default-auth')],
          restartsBefore: { 'default-db': 0, 'default-auth': 0 },
          sample: {
            disk: { size: 100 * GB, used: 40 * GB },
            memory: {
              total: 8 * GB,
              available: 4 * GB,
              free: 1,
              swapTotal: 0,
              swapFree: 0,
              committed: 0,
              commitLimit: 0,
            },
            database: { sizeBytes: 1, walBytes: 1, connections: 10, maxConnections: 100 },
          },
          backups: {
            enabled: true,
            intervalHours: 24,
            retentionDays: 7,
            lastError: null,
            backups: [
              { name: 'a', kind: 'scheduled', createdAt: '2026-12-27T02:00:00Z', sizeBytes: 1 },
            ],
          },
          certificates: [{ host: 'api.example.com', validTo: '2027-03-01T00:00:00Z' }],
          errorCounts: [{ project: 'default', service: 'auth', errors: 3 }],
        },
        NOW
      )
    ).toEqual([])
  })

  it('tells of a pipeline that does not send for minutes, or stopped, without its error', () => {
    const pipeline = (
      minutes: number,
      state: 'failing' | 'locked' | 'ended' = 'failing',
      project = 'default'
    ) => ({
      pipelines: [{ id: 'p1', name: 'Reports', project, state, since: NOW - minutes * 60000 }],
    })
    expect(evaluateChecks(pipeline(2), NOW)).toEqual([])
    expect(evaluateChecks(pipeline(6), NOW)).toMatchObject([
      { key: 'pipelines:p1:failing', severity: 'warning', projectRef: null },
    ])
    expect(evaluateChecks(pipeline(0, 'ended', 'abc'), NOW)).toMatchObject([
      { key: 'pipelines:p1:ended', severity: 'critical', projectRef: 'abc' },
    ])
    expect(evaluateChecks(pipeline(0, 'locked'), NOW)).toMatchObject([
      { severity: 'warning', detail: expect.stringContaining('enter it again') },
    ])
    // Studio restarted in between: the problem goes on
    const openKeys = new Set(['pipelines:p1:failing'])
    expect(evaluateChecks({ ...pipeline(0), openKeys }, NOW)).toHaveLength(1)
    expect(checksThatRan({ pipelines: [] })).toEqual(['pipelines'])
  })

  it('tells of a joined server that is away for minutes, and more loudly when projects are on it', () => {
    const away = (minutes: number, projects: number) => ({
      awayServers: [
        { id: 'srv_1', name: 'Frankfurt', since: NOW - minutes * 60000, projects },
      ],
    })
    expect(evaluateChecks(away(2, 1), NOW)).toEqual([])
    expect(evaluateChecks(away(6, 2), NOW)).toMatchObject([
      { key: 'services:server:srv_1:away', severity: 'critical', detail: expect.stringMatching(/^The 2 projects on it/) },
    ])
    expect(evaluateChecks(away(6, 0), NOW)).toMatchObject([{ severity: 'warning' }])
    // Studio restarted in between: the problem goes on
    const openKeys = new Set(['services:server:srv_1:away'])
    expect(evaluateChecks({ ...away(0, 1), openKeys }, NOW)).toHaveLength(1)
  })

  it('tells a stopped, an unhealthy and a restarting service apart', () => {
    const findings = evaluateChecks(
      {
        containers: [
          container('default-db'),
          container('default-auth', { state: 'exited', exitCode: 1 }),
          container('default-rest', { health: 'unhealthy' }),
          container('default-storage', { restartCount: 7 }),
          container('default-realtime', { state: 'restarting', outOfMemory: true }),
        ],
        restartsBefore: { 'default-storage': 3 },
      },
      NOW
    )
    expect(findings.map((finding) => [finding.key, finding.title])).toEqual([
      ['services:default-auth:stopped', 'Auth is not running'],
      ['services:default-rest:unhealthy', 'The Data API does not answer its health check'],
      ['services:default-storage:restarting', 'Storage keeps restarting'],
      ['services:default-realtime:restarting', 'Realtime keeps restarting'],
    ])
    expect(findings.every((finding) => finding.severity === 'critical')).toBe(true)
    expect(findings[3].detail).toMatch(/more memory than it is allowed/)
    expect(findings[0].link).toBe('/project/:ref/logs?service=auth')
  })

  it('does not count a service that did its one job, a paused project, or old restarts', () => {
    const ref = 'abcdefghijklmnopqrst'
    expect(
      keys({
        containers: [
          container('default-db'),
          container('default-storage-migrate', { state: 'exited', runsOnce: true }),
          // Every service of this project is stopped: it is paused
          container(`socket-${ref}-db`, { state: 'exited' }),
          container(`socket-${ref}-auth`, { state: 'exited', exitCode: 137 }),
          // Restarted often, but long ago
          container('default-auth', { restartCount: 40 }),
        ],
        restartsBefore: { 'default-auth': 39 },
      })
    ).toEqual([])
  })

  it('files a stopped service of a running project under that project', () => {
    const ref = 'abcdefghijklmnopqrst'
    const [finding] = evaluateChecks({
      containers: [
        container(`socket-${ref}-db`),
        container(`socket-${ref}-auth`, { state: 'exited', exitCode: 2 }),
      ],
    })
    expect(finding).toMatchObject({
      key: `services:socket-${ref}-auth:stopped`,
      projectRef: ref,
      title: `Auth of project ${ref} is not running`,
    })
  })

  it('warns about a nearly full disk and ends a little below where it began', () => {
    const disk = (used: number) => ({ sample: { disk: { size: 100 * GB, used: used * GB } } })
    expect(keys(disk(89))).toEqual([])
    expect(evaluateChecks(disk(91))[0]).toMatchObject({
      severity: 'warning',
      title: 'The disk is 91% full',
    })
    expect(evaluateChecks(disk(96))[0].severity).toBe('critical')
    // Open: still a problem at 87%, over below 85%
    expect(keys({ ...disk(87), openKeys: new Set(['disk:full']) })).toEqual(['disk:full'])
    expect(keys({ ...disk(84), openKeys: new Set(['disk:full']) })).toEqual([])
  })

  it('warns about low memory and used-up database connections', () => {
    const memory = (available: number) => ({
      total: 10 * GB,
      available: available * GB,
      free: 0,
      swapTotal: 0,
      swapFree: 0,
      committed: 0,
      commitLimit: 0,
    })
    expect(evaluateChecks({ sample: { memory: memory(0.8) } })[0]).toMatchObject({
      key: 'memory:low',
      severity: 'warning',
    })
    expect(evaluateChecks({ sample: { memory: memory(0.3) } })[0].severity).toBe('critical')
    expect(keys({ sample: { memory: memory(1.2) }, openKeys: new Set(['memory:low']) })).toEqual([
      'memory:low',
    ])
    expect(
      keys({
        sample: { database: { sizeBytes: 1, walBytes: 1, connections: 95, maxConnections: 100 } },
      })
    ).toEqual(['database:connections'])
  })

  it('reports backups that are off, failed or old', () => {
    const backups = {
      enabled: true,
      running: false,
      intervalHours: 24,
      retentionDays: 7,
      lastError: null,
      backups: [],
    }
    const file = (createdAt: string) => ({
      name: 'a',
      kind: 'scheduled' as const,
      createdAt,
      sizeBytes: 1,
    })
    expect(keys({ backups: { ...backups, enabled: false } })).toEqual(['backups:off'])
    expect(
      keys({
        backups: {
          ...backups,
          lastError: { message: 'disk full', at: '2026-12-27T03:00:00Z' },
          backups: [file('2026-12-26T03:00:00Z')],
        },
      })
    ).toEqual(['backups:failed'])
    // A backup made after the failure means it works again
    expect(
      keys({
        backups: {
          ...backups,
          lastError: { message: 'disk full', at: '2026-12-26T03:00:00Z' },
          backups: [file('2026-12-27T03:00:00Z')],
        },
      })
    ).toEqual([])
    const [old] = evaluateChecks(
      { backups: { ...backups, backups: [file('2026-12-23T12:00:00Z')] } },
      NOW
    )
    expect(old).toMatchObject({ key: 'backups:old', title: 'The newest backup is 4 days old' })
    expect(keys({ backups: { ...backups, backups: [file('2026-12-26T00:00:00Z')] } })).toEqual([])
  })

  it('counts the days a certificate has left', () => {
    const at = (validTo: string) =>
      evaluateChecks({ certificates: [{ host: 'api.example.com', validTo }] }, NOW)[0]
    expect(at('2027-01-06T12:00:00Z')).toMatchObject({
      severity: 'warning',
      title: 'The certificate of api.example.com runs out in 10 days',
    })
    expect(at('2026-12-28T13:00:00Z')).toMatchObject({
      severity: 'critical',
      title: expect.stringMatching(/in 1 day$/),
    })
    expect(at('2026-12-26T00:00:00Z').title).toBe('The certificate of api.example.com has run out')
  })

  it('notes a waiting update once per version', () => {
    const update = {
      currentVersion: '0.9.2',
      checkEnabled: true,
      latest: { version: '0.10.0', publishedAt: null, notes: '', url: null, manualReason: null },
      updateAvailable: true,
      checkedAt: '2026-12-27T00:00:00Z',
      checkError: null,
      canInstall: true,
      cannotInstallReason: null,
      job: {} as never,
    }
    expect(evaluateChecks({ update })[0]).toMatchObject({
      key: 'update:0.10.0',
      severity: 'info',
      title: 'Socket 0.10.0 is ready to install',
    })
    expect(keys({ update: { ...update, updateAvailable: false } })).toEqual([])
  })

  it('reports a service that writes many errors, per project', () => {
    const counts = [
      { project: 'default', service: 'auth', errors: 53 },
      { project: 'abcdefghijklmnopqrst', service: 'rest', errors: 8 },
    ]
    expect(keys({ errorCounts: counts })).toEqual(['errors:default:auth'])
    expect(
      keys({ errorCounts: counts, openKeys: new Set(['errors:abcdefghijklmnopqrst:rest']) })
    ).toHaveLength(2)
    expect(evaluateChecks({ errorCounts: counts })[0].link).toBe(
      '/project/:ref/logs?service=auth&level=error'
    )
  })

  it('knows which checks had something to look at', () => {
    expect(checksThatRan({})).toEqual([])
    expect(
      checksThatRan({ containers: [], sample: { disk: { size: 1, used: 0 } }, errorCounts: [] })
    ).toEqual(['services', 'disk', 'errors'])
  })
})
