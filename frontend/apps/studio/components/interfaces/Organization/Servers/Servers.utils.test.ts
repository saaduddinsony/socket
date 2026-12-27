import { describe, expect, it } from 'vitest'

import {
  coordinatesFor,
  describeMachine,
  describeState,
  describeVersion,
  formatAgo,
  formatBytes,
  formatDelay,
  KNOWN_PLACES,
  usedPercent,
} from './Servers.utils'
import type { ClusterServer, ServerHealth } from '@/data/servers/servers-query'

const health: ServerHealth = {
  version: '1.0.0',
  hostname: 'box',
  os: 'Ubuntu 24.04',
  kernel: '6.8',
  arch: 'arm64',
  docker: '27.0',
  containersRunning: 3,
  cpu: { cores: 4, usagePercent: 12.5, load1: 0.4 },
  memory: { total: 8 * 1024 ** 3, available: 6 * 1024 ** 3 },
  disk: { total: 100 * 1024 ** 3, available: 25 * 1024 ** 3 },
  uptimeSeconds: 100,
  at: '2027-01-01T00:00:00Z',
}

const server = (changes: Partial<ClusterServer> = {}): ClusterServer => ({
  id: 'srv_0123456789ab',
  name: 'Second',
  role: 'joined',
  location: '',
  coordinates: null,
  state: 'connected',
  joinExpiresAt: null,
  createdAt: null,
  joinedAt: null,
  lastSeenAt: null,
  connectedSince: null,
  delayMs: 180,
  health,
  update: null,
  ...changes,
})

const now = Date.parse('2027-01-01T12:00:00Z')

describe('known places', () => {
  it('finds a place by full name or by city, whatever the case', () => {
    expect(coordinatesFor('Frankfurt, Germany')).toBe('50.11,8.68')
    expect(coordinatesFor('  dhaka ')).toBe('23.81,90.41')
    expect(coordinatesFor('Singapore')).toBe('1.35,103.82')
    expect(coordinatesFor('My basement')).toBeNull()
    expect(coordinatesFor('')).toBeNull()
  })

  it('holds only coordinates that exist', () => {
    for (const [name, latitude, longitude] of KNOWN_PLACES) {
      expect(Math.abs(latitude), name).toBeLessThanOrEqual(90)
      expect(Math.abs(longitude), name).toBeLessThanOrEqual(180)
    }
    expect(new Set(KNOWN_PLACES.map(([name]) => name)).size).toBe(KNOWN_PLACES.length)
  })
})

describe('numbers', () => {
  it('formats sizes, shares and delays', () => {
    expect(formatBytes(8 * 1024 ** 3)).toBe('8 GB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(null)).toBe('Unknown')
    expect(usedPercent(100, 25)).toBe(75)
    expect(usedPercent(null, 25)).toBeNull()
    expect(usedPercent(100, null)).toBeNull()
    expect(formatDelay(1.84)).toBe('1.8 ms')
    expect(formatDelay(182.4)).toBe('182 ms')
    expect(formatDelay(null)).toBeNull()
  })

  it('says how long ago', () => {
    expect(formatAgo('2027-01-01T11:59:40Z', now)).toBe('less than a minute ago')
    expect(formatAgo('2027-01-01T11:55:00Z', now)).toBe('5 minutes ago')
    expect(formatAgo('2027-01-01T09:00:00Z', now)).toBe('3 hours ago')
    expect(formatAgo(null, now)).toBeNull()
  })
})

describe('what a server is doing', () => {
  it('names each state and what to expect', () => {
    expect(describeState(server(), now)).toEqual({ label: 'Connected', tone: 'good', detail: null })
    expect(
      describeState(server({ state: 'waiting', joinExpiresAt: '2027-01-01T12:12:00Z' }), now).detail
    ).toBe('Its command works for 12 more minutes.')
    expect(describeState(server({ state: 'token-expired' }), now).label).toBe('Never joined')
    expect(
      describeState(server({ state: 'out-of-contact', lastSeenAt: '2027-01-01T11:00:00Z' }), now).detail
    ).toContain('Last heard from 1 hour ago')
  })

  it('describes the machine from what it measured', () => {
    expect(describeMachine(health)).toBe('Ubuntu 24.04 · ARM · 4 cores · 8 GB memory')
    expect(describeMachine({ ...health, os: null, arch: 'x64' })).toBe('Intel/AMD · 4 cores · 8 GB memory')
    expect(describeMachine(null)).toBe('')
  })

  it('speaks up only when a server is on another version', () => {
    expect(describeVersion(server(), '1.0.0')).toBeNull()
    expect(describeVersion(server(), null)).toBeNull()
    expect(describeVersion(server({ role: 'main' }), '1.1.0')).toBeNull()
    expect(describeVersion(server(), '1.1.0')).toBe('Runs version 1.0.0, moving to 1.1.0')
    expect(
      describeVersion(
        server({ update: { version: '1.1.0', state: 'failed', error: 'no such image' } }),
        '1.1.0'
      )
    ).toBe('Runs version 1.0.0 and could not move to 1.1.0: no such image')
  })
})
