import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  cleanHubAddress,
  ClusterError,
  clusterControlToken,
  defaultHubAddress,
  isLocalAddress,
  joinCommand,
  mainServer,
  nodeImage,
} from './cluster'
// The service's own copies: Studio and the service must agree
// @ts-expect-error plain JavaScript without types
import { ownToken } from '../../../cluster/hub.mjs'
// @ts-expect-error plain JavaScript without types
import { deriveKey, formatJoinToken, parseJoinToken } from '../../../cluster/link.mjs'

const token = formatJoinToken('srv_0123456789ab', deriveKey(Buffer.alloc(32, 3), 'join', 'srv_0123456789ab', 1))
const image = 'ghcr.io/owner/studio:1.2.3'

describe('control token', () => {
  it('is the one the cluster service wrote, and nothing Studio could work out', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-token-'))
    const file = path.join(dir, 'token')
    expect(clusterControlToken(file)).toBeNull()
    const made = ownToken(file)
    expect(made).toMatch(/^[a-f0-9]{64}$/)
    expect(clusterControlToken(file)).toBe(made)
    // The service keeps its token over a restart
    expect(ownToken(file)).toBe(made)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    fs.writeFileSync(file, 'not a token')
    expect(clusterControlToken(file)).toBeNull()
    expect(clusterControlToken(undefined)).toBeNull()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('the address a new server calls', () => {
  it('accepts a plain http or https address', () => {
    expect(cleanHubAddress('https://api.example.com/')).toBe('https://api.example.com')
    expect(cleanHubAddress(' http://10.0.0.5:8000 ')).toBe('http://10.0.0.5:8000')
    expect(cleanHubAddress('https://example.com/socket/')).toBe('https://example.com/socket')
  })

  it.each([
    '',
    'api.example.com',
    'ftp://example.com',
    'https://user:pass@example.com',
    'https://example.com/?a=1',
    "https://example.com/'; rm -rf /; '",
    'https://example.com/$(id)',
    'https://example.com/a b',
  ])('refuses %s', (value) => {
    expect(() => cleanHubAddress(value)).toThrow(ClusterError)
  })

  it('knows an address that only works on this machine', () => {
    expect(isLocalAddress('http://localhost:8000')).toBe(true)
    expect(isLocalAddress('http://127.0.0.1:8000')).toBe(true)
    expect(isLocalAddress('http://kong:8000')).toBe(true)
    expect(isLocalAddress('https://api.example.com')).toBe(false)
    expect(defaultHubAddress({ SUPABASE_PUBLIC_URL: 'https://api.example.com/' })).toBe('https://api.example.com')
    expect(defaultHubAddress({})).toBe('')
  })
})

describe('the join command', () => {
  it('is one docker run with the hardening and a token the agent can read', () => {
    const command = joinCommand({ hub: 'https://api.example.com', token, image })
    expect(command.startsWith('docker run -d --name socket-node ')).toBe(true)
    for (const part of [
      '--restart unless-stopped',
      '--no-healthcheck',
      '--read-only',
      '--cap-drop ALL',
      '--security-opt no-new-privileges',
      '-v socket-node:/data',
      '-v /var/run/docker.sock:/var/run/docker.sock',
      "-e SOCKET_HUB='https://api.example.com'",
      `${image} node apps/studio/cluster/node.mjs`,
    ]) {
      expect(command).toContain(part)
    }
    // No port is published and nothing privileged is asked for
    expect(command).not.toMatch(/ -p |--publish|--privileged|--network host|--pid/)
    const sent = /SOCKET_JOIN_TOKEN=(\S+)/.exec(command)?.[1]
    expect(parseJoinToken(sent).serverId).toBe('srv_0123456789ab')
  })

  it("carries this server's choice of networks", () => {
    const part = '-e SOCKET_PROJECT_NETWORKS=own'
    expect(joinCommand({ hub: 'https://api.example.com', token, image })).not.toContain(part)
    expect(joinCommand({ hub: 'https://api.example.com', token, image, separate: true })).toContain(part)
  })

  it('clears the old container first when a server is connected again', () => {
    const command = joinCommand({ hub: 'https://api.example.com', token, image, again: true })
    expect(command.startsWith('docker rm -f socket-node 2>/dev/null; docker run -d ')).toBe(true)
  })

  it('refuses anything that is not a token or an image name', () => {
    expect(() => joinCommand({ hub: 'https://a.example', token: 'x; id', image })).toThrow(ClusterError)
    expect(() => joinCommand({ hub: 'https://a.example', token, image: 'img; id' })).toThrow(ClusterError)
    expect(() => joinCommand({ hub: 'nonsense', token, image })).toThrow(ClusterError)
    expect(() => nodeImage({})).toThrow(/SOCKET_NODE_IMAGE/)
    expect(nodeImage({ SOCKET_NODE_IMAGE: image })).toBe(image)
  })
})

describe('the main server', () => {
  it('reports its own readings and the location from its settings', () => {
    const server = mainServer({
      SOCKET_SERVER_LOCATION: 'Dhaka, Bangladesh',
      SOCKET_SERVER_COORDINATES: '23.81,90.41',
    })
    expect(server.role).toBe('main')
    expect(server.location).toBe('Dhaka, Bangladesh')
    expect(server.coordinates).toEqual({ latitude: 23.81, longitude: 90.41 })
    expect(server.health?.memory.total).toBeGreaterThan(0)
    expect(server.health?.arch).toBe(process.arch)
  })

  it('claims no location it was not given', () => {
    const server = mainServer({})
    expect(server.location).toBe('')
    expect(server.coordinates).toBeNull()
  })
})
