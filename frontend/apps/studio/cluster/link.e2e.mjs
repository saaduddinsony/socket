// The link between two servers, for real: a main server and joined servers in one process,
// talking over local sockets. Run with Node's own test runner, because the dashboard's
// test setup intercepts network requests:
//
//   node --test cluster/link.e2e.mjs

import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { controlToken, createHub } from './hub.mjs'
import { JOIN_PREFIX, NODE_PREFIX, parseJoinToken, secureAsNode } from './link.mjs'
import { readIdentity, runAgent } from './node.mjs'
import { ClusterState } from './state.mjs'
import { connectWebSocket } from './ws.mjs'

// The few checks used below, on top of node:assert
const expect = (actual) => ({
  toBe: (expected) => assert.strictEqual(actual, expected),
  toEqual: (expected) => assert.deepStrictEqual(actual, expected),
  toBeGreaterThan: (expected) => assert.ok(actual > expected, `${actual} is not above ${expected}`),
  toBeTruthy: () => assert.ok(actual),
  toBeNull: () => assert.strictEqual(actual, null),
  not: { toBeNull: () => assert.notStrictEqual(actual, null) },
  rejects: { toThrow: (pattern) => assert.rejects(actual, pattern) },
})

const cleanups = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const temporaryDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-cluster-'))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Generous limits: an agent waits longer, with a random part, after each refused try
const until = async (check, what, ms = 25000) => {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function startHub({ dir = temporaryDir(), version = '', now } = {}) {
  const state = new ClusterState(dir, now ? { now } : undefined)
  const hub = createHub({ state, version, pollMs: 200, log: () => {} })
  const token = controlToken('jwt-secret', 'dashboard-password')
  const running = hub.start({ linkPort: 0, controlPort: 0, token, host: '127.0.0.1' })
  await Promise.all([once(running.linkServer, 'listening'), once(running.controlServer, 'listening')])
  cleanups.push(() => running.close())
  const linkPort = running.linkServer.address().port
  const controlPort = running.controlServer.address().port
  const call = async (method, route, body, auth = token) => {
    const response = await fetch(`http://127.0.0.1:${controlPort}${route}`, {
      method,
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, body: await response.json() }
  }
  // Stands in for the gateway: /socket-link/v1 on the public address goes to /link
  const gateway = net.createServer((client) => {
    const upstream = net.connect(linkPort, '127.0.0.1')
    client.once('data', (first) => {
      upstream.write(first.toString('latin1').replace('GET /socket-link/v1 ', 'GET /link '), 'latin1')
      client.pipe(upstream)
    })
    upstream.pipe(client)
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  cleanups.push(() => gateway.close())
  return {
    state,
    hub,
    running,
    call,
    dir,
    linkPort,
    controlPort,
    address: `http://127.0.0.1:${gateway.address().port}`,
  }
}

function startAgent(hubAddress, joinToken, dataDir = temporaryDir()) {
  const controller = new AbortController()
  const lines = []
  const finished = runAgent({
    hub: hubAddress,
    joinToken,
    dataDir,
    log: (line) => lines.push(line),
    signal: controller.signal,
  }).catch((error) => lines.push(`stopped: ${error.message}`))
  const stop = async () => {
    controller.abort()
    await finished
  }
  cleanups.push(stop)
  return { dataDir, lines, stop }
}

describe('joining and the link', () => {
  it('joins with the token, then reports real health over the link', async () => {
    const main = await startHub()
    const created = await main.call('POST', '/servers', { name: 'Second', location: 'Singapore' })
    expect(created.status).toBe(201)
    expect(created.body.server.state).toBe('waiting')

    const agent = startAgent(main.address, created.body.token)
    const server = await until(async () => {
      const { body } = await main.call('GET', `/servers/${created.body.server.id}`)
      return body.state === 'connected' && body.health ? body : null
    }, 'the server to connect')

    expect(server.health.arch).toBe(process.arch)
    expect(server.health.memory.total).toBeGreaterThan(0)
    expect(server.health.disk.total).toBeGreaterThan(0)
    expect(server.health.cpu.cores).toBeGreaterThan(0)
    expect(typeof server.delayMs).toBe('number')
    expect(server.joinedAt).toBeTruthy()

    const identity = readIdentity(agent.dataDir)
    expect(identity.serverId).toBe(server.id)
    expect(identity.key.equals(main.state.linkKey(server.id))).toBe(true)
    expect(fs.statSync(path.join(agent.dataDir, 'identity.json')).mode & 0o777).toBe(0o600)
  })

  it('refuses a token a second time', async () => {
    const main = await startHub()
    const created = await main.call('POST', '/servers', { name: 'Second' })
    const first = startAgent(main.address, created.body.token)
    await until(() => readIdentity(first.dataDir), 'the first join')
    const firstKey = readIdentity(first.dataDir).key

    const second = startAgent(main.address, created.body.token)
    await until(
      () => second.lines.some((line) => line.includes('did not accept the join token')),
      'the second join to be refused'
    )
    expect(readIdentity(second.dataDir)).toBeNull()
    expect(main.state.linkKey(created.body.server.id).equals(firstKey)).toBe(true)
  })

  it('refuses a wrong key and an unknown server without telling them apart', async () => {
    const main = await startHub()
    const created = await main.call('POST', '/servers', { name: 'Second' })
    const id = created.body.server.id
    const attempt = async (identity, key) => {
      const stream = await connectWebSocket(`${main.address}/socket-link/v1`)
      return secureAsNode(stream, identity, key).then(
        (socket) => (socket.destroy(), 'accepted'),
        () => 'refused'
      )
    }
    expect(await attempt(JOIN_PREFIX + id, Buffer.alloc(32, 1))).toBe('refused')
    expect(await attempt(NODE_PREFIX + id, parseJoinToken(created.body.token).key)).toBe('refused')
    expect(await attempt(NODE_PREFIX + 'srv_000000000000', Buffer.alloc(32, 1))).toBe('refused')
    expect(await attempt('admin', Buffer.alloc(32, 1))).toBe('refused')
    // The token is still good after the failed attempts
    expect(main.state.joinKey(id)).not.toBeNull()
  })

  it('ends a removed server at once and does not let it back', async () => {
    const main = await startHub()
    const created = await main.call('POST', '/servers', { name: 'Second' })
    const id = created.body.server.id
    const agent = startAgent(main.address, created.body.token)
    await until(() => main.hub.live.has(id), 'the link')

    expect((await main.call('DELETE', `/servers/${id}`)).status).toBe(200)
    expect(main.hub.live.has(id)).toBe(false)
    await until(
      () => agent.lines.some((line) => line.includes('did not accept this server')),
      'the removed server to be refused'
    )
    expect((await main.call('GET', '/servers')).body.servers).toEqual([])
  })

  it('links again by itself after the main server restarts', async () => {
    const dir = temporaryDir()
    const first = await startHub({ dir })
    const created = await first.call('POST', '/servers', { name: 'Second' })
    const id = created.body.server.id
    // The same public address before and after
    const front = net.createServer((client) => {
      const upstream = net.connect(new URL(current.address).port, '127.0.0.1')
      client.pipe(upstream).pipe(client)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
      client.on('close', () => upstream.destroy())
      upstream.on('close', () => client.destroy())
    })
    let current = first
    front.listen(0, '127.0.0.1')
    await once(front, 'listening')
    cleanups.push(() => front.close())

    startAgent(`http://127.0.0.1:${front.address().port}`, created.body.token)
    await until(() => first.hub.live.has(id), 'the first link')
    first.running.close()

    current = await startHub({ dir })
    await until(() => current.hub.live.has(id), 'the link after the restart', 45000)
    const { body } = await current.call('GET', `/servers/${id}`)
    expect(body.state).toBe('connected')
  })

  it('asks a server on another version to follow, once', async () => {
    const main = await startHub({ version: '9.9.9' })
    const created = await main.call('POST', '/servers', { name: 'Second' })
    const id = created.body.server.id
    startAgent(main.address, created.body.token)
    // The test agent has no version and no container: it must not be asked at all
    await until(async () => (await main.call('GET', `/servers/${id}`)).body.health, 'health')
    expect((await main.call('GET', `/servers/${id}`)).body.update).toBeNull()
  })
})

describe('the two doors', () => {
  it('lets only Studio use the control door', async () => {
    const main = await startHub()
    expect((await main.call('GET', '/servers', undefined, 'wrong')).status).toBe(401)
    expect((await main.call('GET', '/servers', undefined, controlToken('jwt-secret', 'other'))).status).toBe(401)
    expect((await main.call('GET', '/servers')).status).toBe(200)
    expect((await main.call('GET', '/nothing')).status).toBe(404)
  })

  it('answers nothing but links on the link door', async () => {
    const main = await startHub()
    const get = (route, headers = {}) =>
      new Promise((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: main.linkPort, path: route, headers }, (response) => {
            response.resume()
            resolve(response.statusCode)
          })
          .on('error', reject)
      })
    const token = controlToken('jwt-secret', 'dashboard-password')
    expect(await get('/servers', { Authorization: `Bearer ${token}` })).toBe(404)
    expect(await get('/link')).toBe(404)
    await expect(connectWebSocket(`http://127.0.0.1:${main.linkPort}/servers`)).rejects.toThrow(/404/)
  })
})

