import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  commandAllowed,
  copyOfStartup,
  copySlot,
  readStartup,
  REPLICATION_LOGIN,
  replicationGuard,
} from './feeds.mjs'
import { ClusterState } from './state.mjs'

const COPY = `copy${'a'.repeat(16)}`
const OTHER = `copy${'b'.repeat(16)}`
const slot = copySlot(COPY)

const startup = (params, version = 196608) => {
  const text = Buffer.from(Object.entries(params).flat().map((part) => `${part}\0`).join('') + '\0')
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + text.length, 0)
  head.writeUInt32BE(version, 4)
  return Buffer.concat([head, text])
}
const message = (type, body) => {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(`${body}\0`)
  const head = Buffer.alloc(5)
  head.write(type, 0)
  head.writeUInt32BE(4 + data.length, 1)
  return Buffer.concat([head, data])
}
const hello = startup({ user: REPLICATION_LOGIN, replication: 'true', application_name: slot })

/** What comes through the guard, and what it said about the rest. */
async function through(chunks, copy = COPY) {
  const guard = replicationGuard(copy)
  const passed = []
  guard.on('data', (chunk) => passed.push(chunk))
  const ended = new Promise((resolve) => {
    guard.on('error', (error) => resolve(error.message))
    guard.on('end', () => resolve(null))
  })
  for (const chunk of chunks) if (!guard.destroyed) guard.write(chunk)
  if (!guard.destroyed) guard.end()
  const error = await ended
  return { passed: Buffer.concat(passed), error }
}

describe("a copy's connection to the main database", () => {
  it('passes unchanged, however it is cut into pieces', async () => {
    const all = Buffer.concat([
      hello,
      message('p', 'SCRAM-SHA-256'),
      message('Q', 'IDENTIFY_SYSTEM'),
      message('Q', 'SHOW wal_segment_size'),
      message('Q', `START_REPLICATION SLOT "${slot}" 0/3000000 TIMELINE 1`),
      message('d', Buffer.alloc(3000, 0x51)),
      message('c', Buffer.alloc(0)),
      message('X', Buffer.alloc(0)),
    ])
    for (const size of [1, 7, 1000, all.length]) {
      const chunks = []
      for (let at = 0; at < all.length; at += size) chunks.push(all.subarray(at, at + size))
      const { passed, error } = await through(chunks)
      expect(error).toBeNull()
      expect(passed.equals(all)).toBe(true)
    }
  })

  it.each([
    ['another login', startup({ user: 'supabase_admin', application_name: slot, replication: 'true' })],
    ['SQL on a database', startup({ user: REPLICATION_LOGIN, application_name: slot, replication: 'database' })],
    ['a plain login', startup({ user: REPLICATION_LOGIN, application_name: slot, database: 'postgres' })],
    ['another copy', startup({ user: REPLICATION_LOGIN, application_name: copySlot(OTHER), replication: 'true' })],
    ['a request to cancel', startup({}, 80877102)],
    ['something else', Buffer.from('GET / HTTP/1.1\r\n\r\n')],
  ])('refuses %s before a byte of it is passed on', async (_name, first) => {
    const { passed, error } = await through([first])
    expect(error).toBeTruthy()
    expect(passed).toHaveLength(0)
  })

  it('ends at the first message that is not one a copy sends', async () => {
    for (const bad of [
      message('Q', 'SELECT 1'),
      message('Q', `DROP_REPLICATION_SLOT ${slot}`),
      message('Q', 'CREATE_REPLICATION_SLOT x PHYSICAL'),
      message('Q', `IDENTIFY_SYSTEM; SELECT pg_read_file('/etc/passwd')`),
      message('P', 'extended query'),
      message('Q', 'x'.repeat(5000)),
    ]) {
      const { passed, error } = await through([hello, bad])
      expect(error).toMatch(/not one a copy sends/)
      expect(passed.equals(hello)).toBe(true)
    }
  })

  it('allows its own slot and no other, and no backup into files of the server', () => {
    expect(commandAllowed(`START_REPLICATION SLOT ${slot} PHYSICAL 0/1`, slot)).toBe(true)
    expect(commandAllowed(`START_REPLICATION SLOT ${copySlot(OTHER)} PHYSICAL 0/1`, slot)).toBe(false)
    expect(commandAllowed('START_REPLICATION 0/1', slot)).toBe(false)
    expect(commandAllowed(`START_REPLICATION SLOT ${slot} LOGICAL 0/1`, slot)).toBe(false)
    expect(commandAllowed("BASE_BACKUP ( LABEL 'x', PROGRESS, CHECKPOINT 'fast', TARGET 'client')", slot)).toBe(true)
    expect(commandAllowed("BASE_BACKUP ( TARGET 'server', TARGET_DETAIL '/tmp/x')", slot)).toBe(false)
  })

  it('waits for a whole first message, and never for an endless one', () => {
    expect(readStartup(hello.subarray(0, 20))).toBeNull()
    expect(copyOfStartup(readStartup(hello))).toBe(COPY)
    const huge = Buffer.alloc(8)
    huge.writeUInt32BE(1 << 30, 0)
    expect(() => readStartup(huge)).toThrow()
  })
})

describe('the list of copies', () => {
  const cleanups = []
  afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))
  const open = (dir) => new ClusterState(dir)
  const folder = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-copies-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const fields = (server = 'main') => ({ ref: 'abcdef', server, feed: server !== 'main' })

  it('outlives a restart, and what a copy is of never changes', () => {
    const dir = folder()
    open(dir).putCopy(COPY, fields())
    const state = open(dir)
    expect(state.listCopies()).toMatchObject([{ id: COPY, ref: 'abcdef', server: 'main', lost: null }])
    expect(state.putCopy(COPY, { lost: 'too far behind' }).lost).toBe('too far behind')
    expect(state.putCopy(COPY, { lost: null }).lost).toBeNull()
    expect(() => state.putCopy(COPY, { ref: 'default' })).toThrow(/cannot be changed/)
    expect(() => state.putCopy('../x', fields())).toThrow()
    expect(() => state.putCopy(OTHER, fields('srv_000000000000'))).toThrow()
  })

  it('remembers what a server out of contact still has to delete', () => {
    const dir = folder()
    const state = open(dir)
    const { server } = state.add({ name: 'Far' })
    state.putCopy(COPY, fields(server.id))
    expect(() => state.remove(server.id)).toThrow(/holds a read copy/)
    state.removeCopy(COPY, { leftover: true })
    expect(open(dir).leftovers).toEqual([{ id: COPY, server: server.id }])
    expect(state.listCopies()).toEqual([])
    state.removeCopy(COPY)
    expect(open(dir).leftovers).toEqual([])
  })
})
