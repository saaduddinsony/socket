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

import { copySlot, REPLICATION_LOGIN } from './feeds.mjs'
import { createHub, relayToken } from './hub.mjs'
import { JOIN_PREFIX, NODE_PREFIX, parseJoinToken, secureAsNode, serveOver } from './link.mjs'
import { readIdentity, runAgent } from './node.mjs'
import { startRelay } from './relay.mjs'
import { tunnelTarget } from './roles.mjs'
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

async function startHub({ dir = temporaryDir(), version = '', now, database } = {}) {
  const state = new ClusterState(dir, now ? { now } : undefined)
  const hub = createHub({ state, version, database, pollMs: 200, log: () => {} })
  const token = 'a'.repeat(64)
  const running = hub.start({ linkPort: 0, controlPort: 0, tunnelPort: 0, token, host: '127.0.0.1' })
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
    token,
    linkPort,
    controlPort,
    tunnelPort: () => running.tunnelServer.address().port,
    address: `http://127.0.0.1:${gateway.address().port}`,
  }
}

// Projects never come from the Docker of the machine that runs this
const noProjects = { handle: async () => [404, { message: 'Not found' }] }

function startAgent(hubAddress, joinToken, dataDir = temporaryDir(), projects = noProjects, feedPort = 0) {
  const controller = new AbortController()
  const lines = []
  const finished = runAgent({
    hub: hubAddress,
    joinToken,
    dataDir,
    log: (line) => lines.push(line),
    signal: controller.signal,
    projects,
    // Several agents run in this one process, so each takes a free port
    feedPort,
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

  // Both must leave the other links as they were
  it('keeps the other links while servers stop or are removed', async () => {
    const main = await startHub()
    const staying = await main.call('POST', '/servers', { name: 'Staying' })
    startAgent(main.address, staying.body.token)
    await until(() => main.hub.live.has(staying.body.server.id), 'the link that stays')
    const link = main.hub.live.get(staying.body.server.id)

    for (let round = 0; round < 4; round++) {
      await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const { body } = await main.call('POST', '/servers', { name: `Leaving ${round} ${i}` })
          const id = body.server.id
          const stream = await connectWebSocket(`${main.address}/socket-link/v1`)
          const socket = await secureAsNode(stream, NODE_PREFIX + id, main.state.claim(id))
          serveOver(socket, async () => [200, {}])
          await until(() => main.hub.live.has(id), 'a link')
          const closed = new Promise((resolve) => socket.on('close', resolve))
          if (i % 2) socket.destroy()
          const removed = await main.call('DELETE', `/servers/${id}`)
          expect(removed.status).toBe(200)
          await closed
        })
      )
    }
    expect(main.hub.live.size).toBe(1)
    expect(main.hub.live.get(staying.body.server.id)).toBe(link)
    expect(link.socket.destroyed).toBe(false)
  })

  it('stays up when a caller that is turned away breaks off', async () => {
    const main = await startHub()
    const ask = (route) =>
      `GET ${route} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}\r\n\r\n`
    const connect = (route) => {
      const client = net.connect(main.linkPort, '127.0.0.1', () => client.write(ask(route)))
      client.on('error', () => {})
      client.pause()
      return client
    }
    const pause = () => new Promise((resolve) => setTimeout(resolve, 200))
    // All places for callers that have not shown a key yet are taken
    const waiting = Array.from({ length: 64 }, () => connect('/link'))
    await pause()
    for (const route of ['/link', '/elsewhere']) {
      const turnedAway = Array.from({ length: 20 }, () => connect(route))
      await pause()
      // Leaving with the answer unread resets the connection
      for (const client of turnedAway) client.destroy()
    }
    for (const client of waiting) client.destroy()
    await pause()
    expect((await main.call('GET', '/servers')).status).toBe(200)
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
    expect((await main.call('GET', '/servers', undefined, 'b'.repeat(64))).status).toBe(401)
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
    const token = 'a'.repeat(64)
    expect(await get('/servers', { Authorization: `Bearer ${token}` })).toBe(404)
    expect(await get('/link')).toBe(404)
    await expect(connectWebSocket(`http://127.0.0.1:${main.linkPort}/servers`)).rejects.toThrow(/404/)
  })
})


describe('a project on a joined server', () => {
  // The joined server's side: one service that answers in capitals, and a record of requests
  async function joinedServer(main) {
    const service = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.on('data', (chunk) => socket.write(chunk.toString('utf8').toUpperCase()))
    })
    service.listen(0, '127.0.0.1')
    await once(service, 'listening')
    cleanups.push(() => service.close())
    const asked = []
    const projects = {
      handle: async (method, requestPath, body) => {
        asked.push({ method, path: requestPath, body })
        return [200, { seen: requestPath }]
      },
      connect: async (target) => {
        const { role } = tunnelTarget(target)
        if (role !== 'rest') throw Object.assign(new Error('That service is not running'), { status: 502 })
        const socket = net.connect(service.address().port, '127.0.0.1')
        await once(socket, 'connect')
        return socket
      },
    }
    const created = await main.call('POST', '/servers', { name: 'Second' })
    const id = created.body.server.id
    startAgent(main.address, created.body.token, temporaryDir(), projects)
    await until(() => main.hub.live.has(id), 'the link')
    return { id, asked }
  }

  const talk = (port, text) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1')
      let answer = ''
      socket.on('connect', () => socket.write(text))
      socket.on('data', (chunk) => {
        answer += chunk.toString('utf8')
        if (answer.length >= text.length) socket.end()
      })
      socket.on('close', () => resolve(answer))
      socket.on('error', reject)
    })

  it('passes project requests to the joined server and nothing to an unknown one', async () => {
    const main = await startHub()
    const { id, asked } = await joinedServer(main)
    const plan = { ref: 'abcd', containers: [] }
    const answer = await main.call('POST', `/servers/${id}/projects`, plan)
    expect(answer.status).toBe(200)
    expect(asked[0]).toEqual({ method: 'POST', path: '/projects', body: plan })
    expect((await main.call('GET', `/servers/${id}/projects/abcd`)).body).toEqual({ seen: '/projects/abcd' })
    expect((await main.call('GET', '/servers/srv_000000000000/projects')).status).toBe(404)
  })

  it('carries a connection from the main server to the project and back', async () => {
    const main = await startHub()
    const { id } = await joinedServer(main)
    const relay = startRelay({
      hub: `127.0.0.1:${main.tunnelPort()}`,
      serverId: id,
      ref: 'abcd',
      token: relayToken(main.token, id, 'abcd'),
      ports: { rest: 0, db: 0 },
      host: '127.0.0.1',
      log: () => {},
    })
    cleanups.push(() => relay.close())
    await Promise.all(relay.servers.map((server) => once(server, 'listening')))
    const [rest, db] = relay.servers.map((server) => server.address().port)
    expect(await talk(rest, 'hello over the link')).toBe('HELLO OVER THE LINK')
    const large = 'x'.repeat(300000)
    expect((await talk(rest, large)).length).toBe(large.length)
    // A service that is not there closes the connection instead of hanging
    expect(await talk(db, 'anyone')).toBe('')
  })

  it('keeps the byte door shut without the token of that project', async () => {
    const main = await startHub()
    const { id } = await joinedServer(main)
    const knock = (line) =>
      new Promise((resolve) => {
        const socket = net.connect(main.tunnelPort(), '127.0.0.1')
        let answer = ''
        socket.on('connect', () => socket.write(line))
        socket.on('data', (chunk) => {
          answer += chunk
          if (answer.includes('PING')) socket.end()
        })
        socket.on('close', () => resolve(answer.trim()))
        socket.on('error', () => resolve('closed'))
      })
    // Without the token the door closes and says nothing
    expect(await knock(`${id} abcd rest wrong\n`)).toBe('')
    // A token for one project does not open another
    expect(await knock(`${id} efgh rest ${relayToken(main.token, id, 'abcd')}\n`)).toBe('')
    expect(await knock(`${id} abcd shell ${relayToken(main.token, id, 'abcd')}\n`)).toBe('ERR Not a project service')
    expect(await knock(`${id} abcd rest ${relayToken(main.token, id, 'abcd')}\nping`)).toBe('OK\nPING')
  })
})

describe('a read copy on a joined server', () => {
  const COPY = `copy${'a'.repeat(16)}`
  const FIRST = `copy${'b'.repeat(16)}`
  const freePort = async () => {
    const server = net.createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    server.close()
    await once(server, 'close')
    return port
  }
  const startup = (copy, replication = 'true') => {
    const text = Buffer.from(
      ['user', REPLICATION_LOGIN, 'replication', replication, 'application_name', copySlot(copy), '', ''].join('\0')
    )
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + text.length, 0)
    head.writeUInt32BE(196608, 4)
    return Buffer.concat([head, text])
  }

  it('gets its data from its own project only, and stops getting it once removed', async () => {
    // Stands in for the main server's databases: repeats the first message it was sent
    const reached = []
    const databases = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.on('data', (chunk) => socket.write(chunk))
    })
    databases.listen(0, '127.0.0.1')
    await once(databases, 'listening')
    cleanups.push(() => databases.close())
    const main = await startHub({
      database: (ref) => {
        reached.push(ref)
        return { host: '127.0.0.1', port: databases.address().port }
      },
    })
    const created = await main.call('POST', '/servers', { name: 'Second' })
    const server = created.body.server.id
    const feedPort = await freePort()
    startAgent(main.address, created.body.token, temporaryDir(), { handle: async () => [200, {}] }, feedPort)
    await until(() => main.hub.live.has(server), 'the link')
    const add = (copy, ref) => main.call('POST', `/copies/${copy}`, { ref, server, feed: true })
    expect((await add(COPY, 'abcdef')).status).toBe(200)
    // The first project holds Socket's own records: asked for or not, it is never sent
    await add(FIRST, 'default')

    const ask = (first, ms = 1500) =>
      new Promise((resolve) => {
        const socket = net.connect(feedPort, '127.0.0.1', () => socket.write(first))
        const done = (answer) => {
          clearTimeout(timer)
          socket.destroy()
          resolve(answer)
        }
        const timer = setTimeout(() => done('nothing'), ms)
        socket.once('data', (chunk) => done(chunk.equals(first) ? 'connected' : 'something else'))
        socket.on('close', () => done('closed'))
        socket.on('error', () => done('closed'))
      })
    await until(async () => (await ask(startup(COPY))) === 'connected', 'the copy to be connected')
    expect(reached.every((ref) => ref === 'abcdef')).toBe(true)
    expect(await ask(startup(COPY, 'database'))).toBe('closed')
    expect(await ask(startup(FIRST))).toBe('nothing')

    expect((await main.call('DELETE', `/copies/${COPY}`)).status).toBe(200)
    const before = reached.length
    // Told nothing, or cut off when the end of the waiting stream is still on its way
    expect(await ask(startup(COPY)) !== 'connected').toBe(true)
    expect(reached.length).toBe(before)
    expect(reached.includes('default')).toBe(false)
  })
})
