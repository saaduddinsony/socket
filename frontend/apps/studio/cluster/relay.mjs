// Stands in, on the main server, for a project that runs on a joined server.
//
// The container this runs in carries the network names the project's own containers
// would have had here (socket-<ref>-db, -auth, -rest, -storage). So the gateway, the
// dashboard and backups reach the project exactly as they reach a local one, and every
// connection is carried through the cluster service and the encrypted link.
//
// It holds no key to the link: only a token for the byte door that is good for this one
// project on this one server.

import net from 'node:net'

import { join2 } from './link.mjs'
import { TUNNEL_ROLES, tunnelTarget } from './roles.mjs'

export function openThroughHub({ hubHost, hubPort, serverId, ref, role, token, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const upstream = net.connect(hubPort, hubHost)
    let head = Buffer.alloc(0)
    const fail = (error) => {
      upstream.destroy()
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error('The cluster service did not answer')), timeoutMs)
    upstream.on('error', fail)
    upstream.on('connect', () => upstream.write(`${serverId} ${ref} ${role} ${token}\n`))
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf(10)
      if (end < 0) return head.length > 512 ? fail(new Error('Bad answer')) : undefined
      clearTimeout(timer)
      upstream.off('data', onData)
      upstream.off('error', fail)
      const line = head.subarray(0, end).toString('utf8')
      if (line !== 'OK') return fail(new Error(line.replace(/^ERR /, '')))
      const rest = head.subarray(end + 1)
      if (rest.length) upstream.unshift(rest)
      resolve(upstream)
    }
    upstream.on('data', onData)
  })
}

export function startRelay({
  hub = process.env.SOCKET_RELAY_HUB || 'cluster:3005',
  serverId = process.env.SOCKET_RELAY_SERVER,
  ref = process.env.SOCKET_RELAY_REF,
  token = process.env.SOCKET_RELAY_TOKEN,
  ports = TUNNEL_ROLES,
  host = '0.0.0.0',
  log = (message) => console.log(`${new Date().toISOString()} ${message}`),
} = {}) {
  if (!serverId || !ref || !token) throw new Error('SOCKET_RELAY_SERVER, _REF and _TOKEN are needed')
  const at = hub.lastIndexOf(':')
  const hubHost = hub.slice(0, at)
  const hubPort = Number(hub.slice(at + 1))
  let lastError = ''
  const servers = Object.entries(ports).map(([role, port]) => {
    tunnelTarget(`${ref}/${role}`)
    const server = net.createServer({ pauseOnConnect: true }, (client) => {
      client.on('error', () => {})
      openThroughHub({ hubHost, hubPort, serverId, ref, role, token }).then(
        (upstream) => {
          if (client.destroyed) return upstream.destroy()
          lastError = ''
          join2(client, upstream)
          client.resume()
        },
        (error) => {
          // Say it once, not for every connection of a retrying client
          if (error.message !== lastError) log(`${role}: ${error.message}`)
          lastError = error.message
          // Read what was sent before closing, so the caller sees an end and not a reset
          client.resume()
          client.end()
        }
      )
    })
    server.listen(port, host)
    return server
  })
  return {
    servers,
    close() {
      for (const server of servers) server.close()
    },
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.on('SIGTERM', () => process.exit(0))
  startRelay()
  console.log(`Relay for project ${process.env.SOCKET_RELAY_REF} on server ${process.env.SOCKET_RELAY_SERVER}`)
}
