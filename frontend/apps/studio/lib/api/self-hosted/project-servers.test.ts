import { describe, expect, it } from 'vitest'

import { type ClusterServer } from './cluster'
import { describeJoinedServer, describeServices, placeServers } from './project-servers'

const server = (changes: Partial<ClusterServer>): ClusterServer => ({
  id: 'main',
  name: 'Main server',
  role: 'main',
  location: '',
  coordinates: null,
  state: 'connected',
  joinExpiresAt: null,
  createdAt: null,
  joinedAt: null,
  lastSeenAt: null,
  connectedSince: null,
  delayMs: null,
  health: null,
  update: null,
  ...changes,
})
const main = server({ location: 'Dhaka, Bangladesh', coordinates: { latitude: 23.81, longitude: 90.41 } })
const far = server({
  id: 'srv_1',
  name: 'Frankfurt 1',
  role: 'joined',
  location: 'Frankfurt, Germany',
  coordinates: { latitude: 50.11, longitude: 8.68 },
  joinedAt: '2027-01-01T00:00:00Z',
  delayMs: 120.4,
})

describe('the servers on the globe', () => {
  it('start with the one the project is on', () => {
    expect(placeServers([main, far], 'srv_1').map((item) => item.id)).toEqual(['srv_1', 'main'])
    expect(placeServers([main, far], 'main').map((item) => item.id)).toEqual(['main', 'srv_1'])
  })

  it('are linked only while there is a link, with the time that was measured', () => {
    expect(placeServers([main, far], 'main')[1]).toEqual({
      id: 'srv_1',
      name: 'Frankfurt, Germany',
      coordinates: [8.68, 50.11],
      joinedTo: 'main',
      delayMs: 120.4,
    })
    const cut = placeServers([main, { ...far, state: 'out-of-contact' }], 'main')[1]
    expect(cut).not.toHaveProperty('joinedTo')
    expect(cut).not.toHaveProperty('delayMs')
  })

  it('say which one holds a read copy, and leave out a server that never joined', () => {
    expect(placeServers([main, far], 'main', [{ server: 'srv_1' }])[1].name).toBe('Frankfurt, Germany (read copy)')
    expect(placeServers([main, { ...far, joinedAt: null, state: 'waiting' }], 'main')).toHaveLength(1)
  })

  it('never show another server in place of one whose location is not set', () => {
    const unplaced = { ...far, location: '', coordinates: null }
    expect(placeServers([main, unplaced], 'srv_1')).toEqual([
      { id: 'srv_1', name: 'Frankfurt 1', coordinates: null, joinedTo: 'main', delayMs: 120.4 },
    ])
  })
})

describe("a joined server's numbers", () => {
  it('are the ones it measured', () => {
    const described = describeJoinedServer({
      ...far,
      health: {
        version: '0.13.0',
        hostname: 'far-1',
        os: 'Ubuntu 24.04',
        kernel: '6.8',
        arch: 'arm64',
        docker: '29',
        containersRunning: 5,
        cpu: { cores: 4, usagePercent: 12.5, load1: 0.514 },
        memory: { total: 8 * 1024 ** 3, available: 6 * 1024 ** 3 },
        disk: { total: 100 * 1024 ** 3, available: 25 * 1024 ** 3 },
        uptimeSeconds: 90061,
        at: '2027-01-01T00:00:00Z',
      },
    })
    expect(described.host).toMatchObject({ hostname: 'far-1', region: 'Frankfurt, Germany', uptimeFormatted: '1d 1h 1m' })
    expect(described.cpu).toMatchObject({ cores: 4, model: 'ARM', usagePercent: 12.5, loadAverage: [0.51] })
    expect(described.memory).toMatchObject({ usedPercent: 25, totalFormatted: '8 GB' })
    expect(described.disk).toMatchObject({ usedPercent: 75, freeFormatted: '25 GB' })
  })

  it('call a stopped or missing service unhealthy', () => {
    const services = describeServices(
      { db: { state: 'running', health: 'healthy' }, rest: { state: 'exited' }, storage: null },
      120
    )
    expect(services.map(({ status }) => status)).toEqual(['healthy', 'unhealthy', 'unhealthy'])
    expect(services[2].errorMessage).toContain('missing')
  })
})
