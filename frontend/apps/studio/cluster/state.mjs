// Which servers belong to this Socket, kept by the main server.
//
// Everything lives in two files in the cluster volume: the master secret and the server
// list. Neither is in the database, so nobody with SQL access can read a server's key or
// add a server of their own. The keys themselves are not stored at all: each is worked
// out from the master secret, the server's id and a counter.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { deriveKey, formatJoinToken, newServerId, SERVER_ID } from './link.mjs'

export const JOIN_MINUTES = 30
export const MAX_SERVERS = 50
const COPY_ID = /^copy[a-z]{16}$/
const PROJECT_REF = /^[a-z][a-z0-9]{3,39}$/
/** What may be kept about a read copy, and nothing else. */
const COPY_FIELDS = {
  ref: (value) => PROJECT_REF.test(value),
  server: (value) => value === 'main' || SERVER_ID.test(value),
  // Whether its data goes over the link: not for a copy next to its database
  feed: (value) => typeof value === 'boolean',
  createdAt: (value) => Number.isFinite(Date.parse(value)),
  copiedAt: (value) => value === null || Number.isFinite(Date.parse(value)),
  // Why it no longer follows, or null
  lost: (value) => value === null || (typeof value === 'string' && value.length <= 300),
}
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,59}$/u

export class StateError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function cleanName(value) {
  const name = String(value ?? '').trim()
  if (!NAME.test(name))
    throw new StateError(
      400,
      'Give the server a name of up to 60 letters, digits, spaces, dots or dashes.'
    )
  return name
}

export function cleanLocation(value) {
  const location = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
  if (location.length > 80) throw new StateError(400, 'The location can be up to 80 characters.')
  return location
}

/** "latitude,longitude" or [latitude, longitude] in, {latitude, longitude} or null out. */
export function cleanCoordinates(value) {
  if (value === undefined || value === null || value === '') return null
  const parts = Array.isArray(value)
    ? value
    : typeof value === 'object'
      ? [value.latitude, value.longitude]
      : String(value).split(',')
  if (parts.length !== 2 || parts.some((part) => String(part).trim() === ''))
    throw new StateError(400, 'Write the coordinates as latitude,longitude, for example 50.11,8.68.')
  const latitude = Number(parts[0])
  const longitude = Number(parts[1])
  const valid =
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
  if (!valid)
    throw new StateError(400, 'Write the coordinates as latitude,longitude, for example 50.11,8.68.')
  return { latitude, longitude }
}

export class ClusterState {
  /** @param {string} dir the cluster volume */
  constructor(dir, { now = () => Date.now() } = {}) {
    this.dir = dir
    this.now = now
    this.masterFile = path.join(dir, 'master.key')
    this.listFile = path.join(dir, 'servers.json')
    fs.mkdirSync(dir, { recursive: true })

    if (fs.existsSync(this.masterFile)) {
      this.master = Buffer.from(fs.readFileSync(this.masterFile, 'utf8').trim(), 'hex')
      if (this.master.length !== 32) throw new Error(`${this.masterFile} is damaged`)
    } else {
      this.master = crypto.randomBytes(32)
      fs.writeFileSync(this.masterFile, this.master.toString('hex') + '\n', { mode: 0o600, flag: 'wx' })
    }

    /** Read copies of databases, and servers a removed one still has to be deleted on. */
    this.copiesFile = path.join(dir, 'copies.json')
    /** @type {Map<string, any>} */
    this.copies = new Map()
    /** @type {{id: string, server: string}[]} */
    this.leftovers = []
    if (fs.existsSync(this.copiesFile)) {
      const saved = JSON.parse(fs.readFileSync(this.copiesFile, 'utf8'))
      for (const copy of saved.copies || []) if (COPY_ID.test(copy.id)) this.copies.set(copy.id, copy)
      this.leftovers = (saved.leftovers || []).filter((item) => COPY_ID.test(item?.id))
    }

    /** @type {Map<string, any>} */
    this.servers = new Map()
    if (fs.existsSync(this.listFile)) {
      const saved = JSON.parse(fs.readFileSync(this.listFile, 'utf8'))
      for (const server of saved.servers || []) {
        if (SERVER_ID.test(server.id)) this.servers.set(server.id, server)
      }
    }
  }

  save() {
    const temporary = `${this.listFile}.${process.pid}.tmp`
    fs.writeFileSync(
      temporary,
      JSON.stringify({ version: 1, servers: [...this.servers.values()] }, null, 2) + '\n',
      { mode: 0o600 }
    )
    fs.renameSync(temporary, this.listFile)
  }

  list() {
    return [...this.servers.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  get(id) {
    const server = SERVER_ID.test(String(id)) ? this.servers.get(id) : undefined
    if (!server) throw new StateError(404, 'There is no such server.')
    return server
  }

  #issue(server) {
    server.joinCounter += 1
    server.joinExpiresAt = new Date(this.now() + JOIN_MINUTES * 60000).toISOString()
    const key = deriveKey(this.master, 'join', server.id, server.joinCounter)
    return { token: formatJoinToken(server.id, key), expiresAt: server.joinExpiresAt }
  }

  /** Makes room for a new server and returns the token it joins with. */
  add({ name, location, coordinates }) {
    if (this.servers.size >= MAX_SERVERS)
      throw new StateError(409, `One Socket holds at most ${MAX_SERVERS} joined servers.`)
    const clean = cleanName(name)
    if (this.list().some((server) => server.name.toLowerCase() === clean.toLowerCase()))
      throw new StateError(409, `There is already a server named ${clean}.`)
    const server = {
      id: newServerId(),
      name: clean,
      location: cleanLocation(location),
      coordinates: cleanCoordinates(coordinates),
      state: 'waiting',
      joinCounter: 0,
      joinExpiresAt: null,
      linkCounter: 0,
      createdAt: new Date(this.now()).toISOString(),
      joinedAt: null,
      lastSeenAt: null,
    }
    this.servers.set(server.id, server)
    const issued = this.#issue(server)
    this.save()
    return { server, ...issued }
  }

  /**
   * A new token for a server. For one that had joined, this is how it is connected again
   * after its own volume was lost: the key it held before stops working.
   */
  renew(id) {
    const server = this.get(id)
    server.state = 'waiting'
    const issued = this.#issue(server)
    this.save()
    return { server, ...issued }
  }

  update(id, changes) {
    const server = this.get(id)
    if (changes.name !== undefined) {
      const clean = cleanName(changes.name)
      const taken = this.list().some(
        (other) => other.id !== id && other.name.toLowerCase() === clean.toLowerCase()
      )
      if (taken) throw new StateError(409, `There is already a server named ${clean}.`)
      server.name = clean
    }
    if (changes.location !== undefined) server.location = cleanLocation(changes.location)
    if (changes.coordinates !== undefined)
      server.coordinates = cleanCoordinates(changes.coordinates)
    this.save()
    return server
  }

  remove(id) {
    const server = this.get(id)
    if (this.listCopies().some((copy) => copy.server === server.id))
      throw new StateError(409, `${server.name} holds a read copy. Remove the copy first.`)
    this.servers.delete(server.id)
    this.save()
    // Nobody can be asked to delete them any more
    if (this.leftovers.some((item) => item.server === server.id)) {
      this.leftovers = this.leftovers.filter((item) => item.server !== server.id)
      this.saveCopies()
    }
    return server
  }

  // ---- Read copies. The list is here and not in the database: SQL cannot change where a
  // database is copied to, and restoring a database does not bring back an old list.

  saveCopies() {
    const temporary = `${this.copiesFile}.${process.pid}.tmp`
    fs.writeFileSync(
      temporary,
      JSON.stringify({ version: 1, copies: [...this.copies.values()], leftovers: this.leftovers }, null, 2) + '\n',
      { mode: 0o600 }
    )
    fs.renameSync(temporary, this.copiesFile)
  }

  listCopies() {
    return [...this.copies.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** Adds a copy or changes what is kept about one. */
  putCopy(id, changes) {
    if (!COPY_ID.test(String(id))) throw new StateError(400, 'Not a copy')
    const known = this.copies.get(id)
    const copy = known ? { ...known } : { id, copiedAt: null, lost: null, createdAt: new Date(this.now()).toISOString() }
    for (const [field, valid] of Object.entries(COPY_FIELDS)) {
      if (changes[field] !== undefined) {
        if (!valid(changes[field])) throw new StateError(400, `Not a valid ${field} for a copy`)
        // What a copy is a copy of, and where it is, never changes
        if (known && ['ref', 'server', 'feed'].includes(field) && known[field] !== changes[field])
          throw new StateError(409, `The ${field} of a copy cannot be changed`)
        copy[field] = changes[field]
      } else if (copy[field] === undefined) throw new StateError(400, `A copy needs ${field}`)
    }
    if (copy.server !== 'main') this.get(copy.server)
    this.copies.set(id, copy)
    this.saveCopies()
    return copy
  }

  /** Forgets a copy. `leftover` says that its containers could not be deleted yet. */
  removeCopy(id, { leftover = false } = {}) {
    const copy = this.copies.get(id)
    this.copies.delete(id)
    if (copy && leftover && copy.server !== 'main') this.leftovers.push({ id, server: copy.server })
    else this.leftovers = this.leftovers.filter((item) => item.id !== id)
    this.saveCopies()
    return copy ?? null
  }

  /** The key a server may join with, or null when no unused, unexpired token is out. */
  joinKey(id) {
    const server = this.servers.get(id)
    if (!server || server.state !== 'waiting' || !server.joinExpiresAt) return null
    if (Date.parse(server.joinExpiresAt) < this.now()) return null
    return deriveKey(this.master, 'join', server.id, server.joinCounter)
  }

  /** The key of a server that has joined, or null. */
  linkKey(id) {
    const server = this.servers.get(id)
    if (!server || server.state !== 'joined') return null
    return deriveKey(this.master, 'link', server.id, server.linkCounter)
  }

  /**
   * Uses up the join token and returns the server's own key. Called once the server has
   * proven it holds the token. A second call for the same token fails.
   */
  /** The key a waiting server gets when its join is finished. Nothing changes yet. */
  nextLinkKey(id) {
    if (!this.joinKey(id)) throw new StateError(409, 'This join token was already used or has run out.')
    const server = this.servers.get(id)
    return deriveKey(this.master, 'link', server.id, server.linkCounter + 1)
  }
  claim(id) {
    if (!this.joinKey(id)) throw new StateError(409, 'This join token was already used or has run out.')
    const server = this.servers.get(id)
    server.state = 'joined'
    server.joinExpiresAt = null
    server.linkCounter += 1
    server.joinedAt = new Date(this.now()).toISOString()
    this.save()
    return deriveKey(this.master, 'link', server.id, server.linkCounter)
  }

  seen(id) {
    const server = this.servers.get(id)
    if (server) server.lastSeenAt = new Date(this.now()).toISOString()
  }
}
