import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { cpuPercent, parseMeminfo } from './host.mjs'
import { cleanStatus } from './hub.mjs'
import { acceptPlan, createProjects, madeHere, PlanError, PROJECT_NETWORK, tarOf } from './projects.mjs'
import { tunnelTarget } from './roles.mjs'
import {
  deriveKey,
  formatJoinToken,
  parseJoinToken,
} from './link.mjs'
import { linkAddress, needsJoin } from './node.mjs'
import { projectNetworks } from '../provisioner/networks.mjs'
import {
  assertVersion,
  imageRepository,
  isOlder,
  ownEnv,
  readableError,
  replacementBody,
} from './replace.mjs'
import { cleanCoordinates, ClusterState } from './state.mjs'
import { encodeFrame, FrameParser } from './ws.mjs'

const cleanups = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const temporaryDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-cluster-'))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('websocket frames', () => {
  it.each([0, 1, 125, 126, 65535, 65536, 200000])('carries %i bytes both ways', (size) => {
    const payload = Buffer.alloc(size, 7)
    for (const masked of [true, false]) {
      const frames = []
      const parser = new FrameParser({ expectMasked: masked })
      const wire = encodeFrame(0x2, payload, masked)
      // Arrives in pieces
      parser.push(wire.subarray(0, 3), (op, data) => frames.push([op, data]))
      parser.push(wire.subarray(3), (op, data) => frames.push([op, data]))
      expect(frames).toHaveLength(1)
      expect(frames[0][0]).toBe(0x2)
      expect(frames[0][1].equals(payload)).toBe(true)
    }
  })

  it('refuses what a peer of ours never sends', () => {
    const none = () => {}
    expect(() =>
      new FrameParser({ expectMasked: true }).push(encodeFrame(0x2, Buffer.from('x'), false), none)
    ).toThrow(/masking/)
    expect(() =>
      new FrameParser({ expectMasked: false, maxBytes: 10 }).push(
        encodeFrame(0x2, Buffer.alloc(11), false),
        none
      )
    ).toThrow(/too large/)
    const huge = Buffer.alloc(10)
    huge[0] = 0x82
    huge[1] = 127
    huge.writeBigUInt64BE(2n ** 40n, 2)
    expect(() => new FrameParser({ expectMasked: false }).push(huge, none)).toThrow(/too large/)
    const compressed = encodeFrame(0x2, Buffer.from('x'), false)
    compressed[0] |= 0x40
    expect(() => new FrameParser({ expectMasked: false }).push(compressed, none)).toThrow(/extensions/)
  })
})

describe('join tokens and keys', () => {
  it('round-trips a token and refuses anything else', () => {
    const key = deriveKey(Buffer.alloc(32, 1), 'join', 'srv_0123456789ab', 1)
    const token = formatJoinToken('srv_0123456789ab', key)
    expect(parseJoinToken(` ${token}\n`)).toEqual({ serverId: 'srv_0123456789ab', key })
    expect(() => parseJoinToken('sjt1.srv_0123456789ab.short')).toThrow(/not a Socket join token/)
    expect(() => parseJoinToken('')).toThrow()
  })

  it('gives every server, purpose and counter a different key', () => {
    const master = Buffer.alloc(32, 9)
    const keys = [
      deriveKey(master, 'join', 'srv_0123456789ab', 1),
      deriveKey(master, 'join', 'srv_0123456789ab', 2),
      deriveKey(master, 'link', 'srv_0123456789ab', 1),
      deriveKey(master, 'link', 'srv_ba9876543210', 1),
      deriveKey(Buffer.alloc(32, 8), 'link', 'srv_ba9876543210', 1),
    ].map((key) => key.toString('hex'))
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('server list', () => {
  it('keeps its files private and survives a restart', () => {
    const dir = temporaryDir()
    const state = new ClusterState(dir)
    const { server, token } = state.add({ name: 'Frankfurt 1', location: 'Frankfurt, Germany', coordinates: '50.11,8.68' })
    expect(fs.statSync(path.join(dir, 'master.key')).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.join(dir, 'servers.json')).mode & 0o777).toBe(0o600)
    // No key is written to the list
    const saved = fs.readFileSync(path.join(dir, 'servers.json'), 'utf8')
    expect(saved).not.toContain(token.split('.')[2])

    const again = new ClusterState(dir)
    expect(again.get(server.id).coordinates).toEqual({ latitude: 50.11, longitude: 8.68 })
    expect(again.joinKey(server.id)?.equals(parseJoinToken(token).key)).toBe(true)
  })

  it('lets a token be used once, and only in time', () => {
    let clock = Date.parse('2027-01-01T00:00:00Z')
    const state = new ClusterState(temporaryDir(), { now: () => clock })
    const { server } = state.add({ name: 'a' })
    expect(state.linkKey(server.id)).toBeNull()
    const link = state.claim(server.id)
    expect(state.linkKey(server.id)?.equals(link)).toBe(true)
    expect(state.joinKey(server.id)).toBeNull()
    expect(() => state.claim(server.id)).toThrow(/already used/)

    const second = state.add({ name: 'b' })
    clock += 31 * 60000
    expect(state.joinKey(second.server.id)).toBeNull()
    expect(() => state.claim(second.server.id)).toThrow()
  })

  it('makes the old key useless when a server is connected again or removed', () => {
    const state = new ClusterState(temporaryDir())
    const { server, token } = state.add({ name: 'a' })
    const firstLink = state.claim(server.id)
    const renewed = state.renew(server.id)
    expect(renewed.token).not.toBe(token)
    expect(state.linkKey(server.id)).toBeNull()
    const secondLink = state.claim(server.id)
    expect(secondLink.equals(firstLink)).toBe(false)
    state.remove(server.id)
    expect(state.linkKey(server.id)).toBeNull()
    expect(() => state.get(server.id)).toThrow(/no such server/)
  })

  it('checks names, duplicates and coordinates', () => {
    const state = new ClusterState(temporaryDir())
    state.add({ name: 'Dhaka' })
    expect(() => state.add({ name: 'dhaka' })).toThrow(/already a server/)
    expect(() => state.add({ name: '<script>' })).toThrow(/name/)
    expect(() => state.add({ name: '' })).toThrow(/name/)
    expect(() => state.add({ name: 'x', coordinates: '95,10' })).toThrow(/latitude,longitude/)
    expect(cleanCoordinates('')).toBeNull()
    expect(cleanCoordinates([23.8, 90.4])).toEqual({ latitude: 23.8, longitude: 90.4 })
  })
})

describe('agent settings', () => {
  it('builds the link address from the main address', () => {
    expect(linkAddress('https://api.example.com')).toBe('https://api.example.com/socket-link/v1')
    expect(linkAddress('http://10.0.0.5:8000/')).toBe('http://10.0.0.5:8000/socket-link/v1')
    expect(() => linkAddress('ftp://example.com')).toThrow(/http/)
  })

  it('joins only when it has to', () => {
    const identity = { serverId: 'srv_0123456789ab' }
    expect(needsJoin(null, { serverId: 'srv_0123456789ab' })).toBe(true)
    expect(needsJoin(identity, null)).toBe(false)
    expect(needsJoin(identity, { serverId: 'srv_0123456789ab' })).toBe(false)
    expect(needsJoin(identity, { serverId: 'srv_ba9876543210' })).toBe(true)
  })
})

describe('moving to another version', () => {
  it('takes a version number and nothing else', () => {
    expect(assertVersion('1.2.3')).toBe('1.2.3')
    for (const bad of ['latest', '1.2', '1.2.3; rm -rf /', 'evil/image:1.2.3', '', undefined])
      expect(() => assertVersion(bad)).toThrow(/1\.2\.3/)
  })

  it('puts Docker\'s refusal into words', () => {
    expect(readableError('{"message":"pull access denied for x"}')).toBe('pull access denied for x')
    expect(readableError('{"status":"Pulling"}\n{"errorDetail":{"message":"no space left"},"error":"no space left"}')).toBe(
      'no space left'
    )
    expect(readableError('plain words')).toBe('plain words')
  })

  it('keeps the image the server already runs', () => {
    expect(imageRepository('ghcr.io/owner/studio:0.9.0')).toBe('ghcr.io/owner/studio')
    expect(imageRepository('registry.example:5000/owner/studio:0.9.0')).toBe('registry.example:5000/owner/studio')
    expect(imageRepository('registry.example:5000/owner/studio')).toBe('registry.example:5000/owner/studio')
    expect(imageRepository('studio@sha256:abc')).toBe('studio')
  })

  it('carries the settings a person made, not the old image defaults', () => {
    expect(
      ownEnv(['SOCKET_VERSION=0.9.0', 'PATH=/bin', 'SOCKET_HUB=https://a'], ['SOCKET_VERSION=0.9.0', 'PATH=/bin'])
    ).toEqual(['SOCKET_HUB=https://a'])

    const old = {
      Id: 'abcdef0123456789',
      Config: {
        Env: ['SOCKET_VERSION=0.9.0', 'SOCKET_HUB=https://a'],
        Cmd: ['node', 'apps/studio/cluster/node.mjs'],
        Entrypoint: ['docker-entrypoint.sh'],
        User: 'root',
        WorkingDir: '/app',
        Healthcheck: { Test: ['NONE'] },
      },
      HostConfig: { Binds: ['socket-node:/data'], CapDrop: ['ALL'], ReadonlyRootfs: true },
      NetworkSettings: { Networks: { bridge: { Aliases: null }, extra: { Aliases: ['abcdef012345', 'node'] } } },
    }
    const image = {
      Config: {
        Env: ['SOCKET_VERSION=0.9.0'],
        Entrypoint: ['docker-entrypoint.sh'],
        WorkingDir: '/app',
        Healthcheck: { Test: ['CMD', 'node', 'check'] },
      },
    }
    const { body, otherNetworks } = replacementBody(old, image, 'ghcr.io/owner/studio:1.0.0')
    expect(body.Image).toBe('ghcr.io/owner/studio:1.0.0')
    expect(body.Env).toEqual(['SOCKET_HUB=https://a'])
    expect(body.Entrypoint).toBeUndefined()
    expect(body.WorkingDir).toBeUndefined()
    expect(body.Healthcheck).toEqual({ Test: ['NONE'] })
    expect(body.HostConfig).toBe(old.HostConfig)
    expect(Object.keys(body.NetworkingConfig.EndpointsConfig)).toEqual(['bridge'])
    expect(otherNetworks).toEqual([{ name: 'extra', aliases: ['node'] }])
  })
})

describe('health readings', () => {
  it('works out processor use from two readings', () => {
    expect(cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 })).toBe(50)
    expect(cpuPercent({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBeNull()
    expect(cpuPercent(null, { idle: 1, total: 2 })).toBeNull()
  })

  it('reads memory the way Linux reports it', () => {
    expect(parseMeminfo('MemTotal:       8000000 kB\nMemFree: 1 kB\nMemAvailable:   2000000 kB\n')).toEqual({
      total: 8000000 * 1024,
      available: 2000000 * 1024,
    })
    expect(parseMeminfo('nothing')).toEqual({ total: null, available: null })
  })
})

describe('what the main server may ask of a joined server', () => {
  it('does not take a server back to an older version', () => {
    expect(isOlder('0.9.1', '0.9.2')).toBe(true)
    expect(isOlder('0.9.9', '0.10.0')).toBe(true)
    expect(isOlder('1.0.0', '0.99.99')).toBe(false)
    expect(isOlder('0.9.2', '0.9.2')).toBe(false)
    // A server that does not know its own version can still be given one
    expect(isOlder('0.9.2', '')).toBe(false)
  })
})

describe('what a joined server says about itself', () => {
  it('is cut down to the known fields and their types', () => {
    const cleaned = cleanStatus({
      version: '<script>alert(1)</script>',
      hostname: 'h'.repeat(5000),
      os: { toString: 'x' },
      arch: 'arm64',
      cpu: { cores: '8', usagePercent: 12.5, load1: Infinity },
      memory: { total: 1024, available: 'lots', extra: 'x'.repeat(1000) },
      disk: null,
      somethingElse: 'x'.repeat(100000),
    })
    expect(cleaned.version).toBe('')
    expect(cleaned.hostname).toHaveLength(100)
    expect(cleaned.os).toBeNull()
    expect(cleaned.arch).toBe('arm64')
    expect(cleaned.cpu).toEqual({ cores: null, usagePercent: 12.5, load1: null })
    expect(cleaned.memory).toEqual({ total: 1024, available: null })
    expect(cleaned.disk).toEqual({ total: null, available: null })
    expect(Object.keys(cleaned)).not.toContain('somethingElse')
    expect(cleanStatus(null).cpu.cores).toBeNull()
    expect(cleanStatus({ version: '1.2.3' }).version).toBe('1.2.3')
  })
})

describe('a project plan on a joined server', () => {
  const container = (role, extra = {}, host = {}) => ({
    role,
    name: `socket-abcd-${role}`,
    body: {
      Image: role === 'db' ? 'supabase/postgres:15.8.1.085' : 'postgrest/postgrest:v14.1',
      Env: ['A=1'],
      Cmd: null,
      Entrypoint: null,
      Healthcheck: { Test: ['CMD', 'true'], Interval: 5000000000 },
      Labels: { anything: 'ignored' },
      HostConfig: {
        RestartPolicy: { Name: 'always' },
        NetworkMode: 'host',
        Binds: role === 'db' ? ['socket-abcd-db-data:/var/lib/postgresql/data'] : [],
        Memory: 536870912,
        ...host,
      },
      NetworkingConfig: { EndpointsConfig: { other: {} } },
      ...extra,
    },
  })
  const plan = (...containers) => ({ ref: 'abcd', containers })

  it('builds the parts that touch the host itself', () => {
    const { containers, initFiles } = acceptPlan({
      ...plan(container('rest'), container('db')),
      initFiles: Buffer.from('tar').toString('base64'),
    })
    expect(containers.map((item) => item.role)).toEqual(['db', 'rest'])
    const db = containers[0].body
    expect(db.HostConfig.NetworkMode).toBe(PROJECT_NETWORK)
    expect(db.HostConfig.RestartPolicy).toEqual({ Name: 'unless-stopped' })
    expect(db.HostConfig.SecurityOpt).toEqual(['no-new-privileges:true'])
    expect(db.HostConfig.CapDrop).toEqual(['ALL'])
    expect(db.HostConfig.CapAdd).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'])
    expect(db.HostConfig.PidsLimit).toBe(2048)
    // The service whose plan names no memory limit still gets one
    expect(containers[1].body.HostConfig.Memory).toBeGreaterThan(0)
    expect(db.Labels).toEqual({ 'socket.project': 'abcd', 'socket.role': 'db' })
    expect(Object.keys(db.NetworkingConfig.EndpointsConfig)).toEqual([PROJECT_NETWORK])
    expect(containers[0].volumes).toEqual(['socket-abcd-db-data'])
    expect(initFiles.toString()).toBe('tar')
  })

  it.each([
    ['a host folder', container('db', {}, { Binds: ['/:/host'] })],
    ['the Docker socket', container('db', {}, { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] })],
    ["another project's volume", container('db', {}, { Binds: ['socket-efgh-db-data:/data'] })],
    ['a volume that only starts like its own', container('db', {}, { Binds: ['socket-abcde-db-data:/data'] })],
    ['extra privileges', container('db', {}, { Privileged: true })],
    ['a capability', container('db', {}, { CapAdd: ['SYS_ADMIN'] })],
    ["the host's processes", container('db', {}, { PidMode: 'host' })],
    ['a device', container('db', {}, { Devices: [{ PathOnHost: '/dev/sda' }] })],
    ['a published port', container('db', {}, { PortBindings: { '5432/tcp': [{ HostPort: '5432' }] } })],
    ['another user', container('db', { User: 'root' })],
    ['an image that is not on the list', container('db', { Image: 'evil/miner:latest' })],
    ['an image that only starts like one on the list', container('db', { Image: 'supabase/postgres-evil:1' })],
    ['another name', { ...container('db'), name: 'default-db' }],
    ['a service nobody knows', { ...container('db'), role: 'shell' }],
  ])('refuses %s', (_what, bad) => {
    expect(() => acceptPlan(plan(bad))).toThrow(PlanError)
  })

  it('needs a database, a real ref and nothing it does not know', () => {
    expect(() => acceptPlan(plan(container('rest')))).toThrow(/no database/)
    expect(() => acceptPlan({ ref: 'default', containers: [container('db')] })).toThrow(PlanError)
    expect(() => acceptPlan({ ...plan(container('db')), hostCommand: 'id' })).toThrow(/does not accept/)
    expect(() => acceptPlan(plan(container('db'), container('db')))).toThrow(PlanError)
  })

  it('names only services of projects for a tunnel', () => {
    expect(tunnelTarget('abcd/db')).toEqual({ ref: 'abcd', role: 'db', host: 'socket-abcd-db', port: 5432 })
    for (const bad of ['abcd/shell', 'default/db', 'abcd/db/extra', '../db', 'abcd', 'ABCD/db', 'abcd/constructor']) {
      expect(() => tunnelTarget(bad)).toThrow()
    }
  })

  it('writes one file as an archive Docker can unpack', () => {
    const tar = tarOf('50-studio.env', 'A=1\n')
    expect(tar.length % 512).toBe(0)
    expect(tar.subarray(0, 13).toString()).toBe('50-studio.env')
    expect(tar.subarray(257, 262).toString()).toBe('ustar')
    expect(tar.subarray(512, 516).toString()).toBe('A=1\n')
  })
})

describe('networks on a joined server', () => {
  const inspect = (name, networks) => ({
    Id: name,
    Name: `/${name}`,
    NetworkSettings: { Networks: Object.fromEntries(networks.map((network) => [network, {}])) },
  })
  const main = 'socket-alpha1-network'

  const made = (kind) => ({
    Name: projectNetworks('alpha1')[kind],
    Labels: { 'socket.network': `project-${kind}`, 'socket.project': 'alpha1' },
  })

  it('looks after the projects that it made, and not after those of a Socket server beside it', () => {
    const all = { networks: ['main', 'functions', 'images'].map(made), standIn: false }
    const one = { networks: [made('main')], standIn: false }
    expect(madeHere('alpha1', [inspect('db', [PROJECT_NETWORK])], { networks: [], standIn: false })).toBe(true)
    expect(madeHere('alpha1', [inspect('db', [main]), inspect('rest', [PROJECT_NETWORK, main])], one)).toBe(true)
    expect(madeHere('alpha1', [inspect('db', ['default-network'])], one)).toBe(false)
    // With Image resizing switched off no container is on the network for images
    expect(madeHere('alpha1', [inspect('db', [main]), inspect('storage', [main])], all)).toBe(false)
    // Without what `docker network prune` takes away
    expect(madeHere('alpha1', [inspect('db', [main])], { ...one, networks: [made('main'), made('functions')] })).toBe(false)
    // The server beside it has a stand-in for it, with networks of its own
    expect(madeHere('alpha1', [inspect('db', [main])], { ...all, standIn: true })).toBe(true)
  })

  it('leaves a project of a server beside it on its network when it has no such setting itself', async () => {
    const all = {
      agent: inspect('agent', [PROJECT_NETWORK]),
      'socket-alpha1-db': inspect('socket-alpha1-db', [main]),
      'socket-alpha1-storage': inspect('socket-alpha1-storage', [main]),
    }
    const docker = vi.fn(async (method, path) => {
      if (path.startsWith('/containers/json')) return { data: Object.keys(all).map((name) => ({ Names: [`/${name}`] })) }
      return { status: 200, data: path === '/networks' ? ['main', 'functions', 'images'].map(made) : {} }
    })
    const inspectContainer = async (name) => all[name] ?? null
    await createProjects({ docker, dockerRaw: vi.fn(), inspectContainer, self: 'agent', separate: false }).moveAll()
    expect(docker.mock.calls.filter(([method]) => method !== 'GET')).toEqual([])
  })

  it('takes a container off the shared network also when it is on its own one already', async () => {
    const all = {
      agent: inspect('agent', [main]),
      'socket-alpha1-db': inspect('socket-alpha1-db', [PROJECT_NETWORK, main]),
      'socket-alpha1-rest': inspect('socket-alpha1-rest', [PROJECT_NETWORK]),
      'socket-beta22-db': inspect('socket-beta22-db', ['default-network']),
    }
    const done = []
    const docker = vi.fn(async (method, path, body) => {
      if (path.startsWith('/containers/json')) return { data: Object.keys(all).map((name) => ({ Names: [`/${name}`] })) }
      if (method === 'POST') done.push([path, body.Container])
      return { status: 200, data: path === '/networks' ? [made('main')] : {} }
    })
    const projects = createProjects({
      docker,
      dockerRaw: vi.fn(),
      inspectContainer: async (name) => all[name] ?? null,
      self: 'agent',
      separate: true,
    })
    await projects.moveAll()
    expect(done).toEqual([
      ['/networks/socket-projects/disconnect', 'socket-alpha1-db'],
      [`/networks/${main}/connect`, 'socket-alpha1-rest'],
      ['/networks/socket-projects/disconnect', 'socket-alpha1-rest'],
    ])
  })
})
