import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildStorageMoveContainer, readMoveLog } from './spec.mjs'
import {
  checkBucket,
  clearable,
  copyMissing,
  explainS3,
  keyOf,
  MARKER,
  missingIn,
  MoveError,
  parseEnvFile,
  verify,
} from './storage-move.mjs'

let folder
beforeEach(() => {
  folder = mkdtempSync(`${tmpdir()}/storage-move-`)
})
afterEach(() => rmSync(folder, { recursive: true }))

/** Two places in memory. `rows` is what the database lists. */
function world({ local = {}, remote = {}, rows }) {
  const here = new Map(Object.entries(local))
  const there = new Map(Object.entries(remote))
  const texts = new Map()
  const places = {
    tenant: 'stub',
    storageRoot: folder,
    listLocal: async () => new Map(here),
    listRemote: async (prefix = 'stub/') =>
      new Map([...there].filter(([key]) => key.startsWith(prefix))),
    upload: vi.fn(async (key) => void there.set(key, here.get(key))),
    download: vi.fn(async (key) => void here.set(key, there.get(key))),
    stillThere: async (key, onDisk) => (onDisk ? here : there).has(key),
    putText: async (key, text) => {
      texts.set(key, text)
      there.set(key, text.length)
    },
    getText: async (key) => texts.get(key),
    removeRemote: async (key) => void there.delete(key),
  }
  return { here, there, texts, places, known: async () => new Set(rows ?? Object.keys(local)) }
}
const report = () => {}

describe('copying files to the other place', () => {
  it('copies every file the database lists, and only what is not there yet', async () => {
    const { there, here, places, known } = world({
      local: { 'stub/a/1.txt/v1': 5, 'stub/a/1.txt/v2': 6, 'stub/a/2.txt/v1': 7 },
      remote: { 'stub/a/2.txt/v1': 7 },
    })
    await copyMissing({ places, outward: true, known, report })
    expect(Object.fromEntries(there)).toEqual(Object.fromEntries(here))
    expect(places.upload).toHaveBeenCalledTimes(2)
  })

  it('copies a file again when only a part of it arrived', async () => {
    const { there, places, known } = world({ local: { k: 100 }, remote: { k: 40 } })
    // the fake lists everything under any prefix that fits
    places.listRemote = async () => new Map(there)
    await copyMissing({ places, outward: true, known, report })
    expect(there.get('k')).toBe(100)
  })

  it('does not bring back in the new place what someone deleted', async () => {
    const { there, places, known } = world({
      local: { 'stub/a/deleted/v1': 5, 'stub/a/kept/v1': 5, 'stub/a/kept/v1.info': 2 },
      rows: ['stub/a/kept/v1'],
    })
    await copyMissing({ places, outward: true, known, report })
    expect([...there.keys()].sort()).toEqual(['stub/a/kept/v1', 'stub/a/kept/v1.info'])
  })

  it('tries a file three times, then stops with the reason', async () => {
    const { places, known } = world({ local: { 'stub/a/1/v': 5 } })
    places.upload = vi.fn(async () => {
      throw Object.assign(new Error('nope'), { name: 'AccessDenied' })
    })
    await expect(copyMissing({ places, outward: true, known, report, waitMs: 0 })).rejects.toThrow(
      /list, read, write and delete/
    )
    expect(places.upload).toHaveBeenCalledTimes(3)
  })

  it('goes on when a file was deleted while it was being copied', async () => {
    const { here, places, known } = world({ local: { 'stub/a/1/v': 5, 'stub/a/2/v': 5 } })
    const upload = places.upload
    places.upload = async (key) => {
      if (key !== 'stub/a/1/v') return upload(key)
      here.delete(key)
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    }
    await copyMissing({ places, outward: true, known, report, waitMs: 0 })
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('does not start to fill a disk that is too small', async () => {
    const { places, known } = world({ remote: { 'stub/a/1/v': 1e18 }, rows: ['stub/a/1/v'] })
    await expect(copyMissing({ places, outward: false, known, report })).rejects.toThrow(
      /too little free disk space/
    )
    expect(places.download).not.toHaveBeenCalled()
  })
})

describe('checking before the switch', () => {
  it('refuses while one file is missing or has another size', async () => {
    for (const remote of [{ 'stub/a/1/v': 5 }, { 'stub/a/1/v': 5, 'stub/a/2/v': 1 }]) {
      const { places, known } = world({ local: { 'stub/a/1/v': 5, 'stub/a/2/v': 6 }, remote })
      await expect(verify({ places, outward: true, known })).rejects.toThrow(MoveError)
    }
  })

  it('says how many files were missing before the move', async () => {
    const { places, known } = world({
      local: { 'stub/a/1/v': 5 },
      remote: { 'stub/a/1/v': 5 },
      rows: ['stub/a/1/v', 'stub/a/lost/v'],
    })
    expect(await verify({ places, outward: true, known })).toEqual({
      files: 1,
      bytes: 5,
      missingBefore: 1,
    })
  })

  it('wants the files of a restore that can be undone, without counting them as lost', async () => {
    const { places } = world({
      local: { 'stub/a/1/v': 5, 'stub/a/before/v': 7 },
      remote: { 'stub/a/1/v': 5 },
    })
    const current = async () => new Set(['stub/a/1/v'])
    const known = async () => new Set(['stub/a/1/v', 'stub/a/before/v', 'stub/a/gone/v'])
    await expect(verify({ places, outward: true, known, current })).rejects.toThrow(/1 files/)
    await copyMissing({ places, outward: true, known, report: () => {} })
    expect(await verify({ places, outward: true, known, current })).toEqual({
      files: 1,
      bytes: 5,
      missingBefore: 0,
    })
  })

  it('names old versions and files from before versions the way Storage does', () => {
    expect(keyOf('stub', { bucket_id: 'b', name: 'x/y.txt', version: 'v1' })).toBe(
      'stub/b/x/y.txt/v1'
    )
    expect(keyOf('stub', { bucket_id: 'b', name: 'y.txt', version: null })).toBe('stub/b/y.txt')
  })
})

describe('removing the copy on this server', () => {
  it('keeps a file that the bucket does not hold in full', () => {
    const local = new Map([
      ['a', 1],
      ['b', 2],
      ['c', 3],
      ['deleted', 4],
    ])
    const remote = new Map([
      ['a', 1],
      ['b', 1],
    ])
    expect(clearable(local, remote, new Set(['a', 'b', 'c']))).toEqual({
      keys: ['a', 'deleted'],
      kept: ['b', 'c'],
    })
  })
})

describe('checking a bucket', () => {
  it('leaves nothing behind in an empty bucket', async () => {
    const { there, places } = world({})
    expect(await checkBucket(places, 'server-1')).toEqual({ marked: false })
    expect(there.size).toBe(0)
  })

  it('refuses the bucket of another server and one with files in the way', async () => {
    const other = world({})
    await other.places.putText(MARKER, JSON.stringify({ server: 'server-2' }))
    await expect(checkBucket(other.places, 'server-1')).rejects.toThrow(/another Socket server/)
    const used = world({ remote: { 'stub/photo.jpg': 3 } })
    await expect(checkBucket(used.places, 'server-1')).rejects.toThrow(/empty bucket/)
  })

  it('takes over the bucket of a lost server only when asked to', async () => {
    const lost = world({ remote: { 'stub/a/1/v': 3 } })
    await lost.places.putText(MARKER, JSON.stringify({ server: 'server-2' }))
    await expect(checkBucket(lost.places, 'server-1')).rejects.toThrow(/lost server/)
    // Not marked as this server's yet: the copy does that
    expect(await checkBucket(lost.places, 'server-1', true)).toEqual({ marked: false })
    expect([...lost.there.keys()]).toContain('stub/a/1/v')
  })

  it('names the switch that is the usual reason for an unknown address', async () => {
    const { places } = world({})
    places.putText = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND files.s3.local'), { code: 'ENOTFOUND' })
    }
    places.pathStyle = false
    await expect(checkBucket(places, 's')).rejects.toThrow(/Bucket name in the path/)
    places.pathStyle = true
    await expect(checkBucket(places, 's')).rejects.toThrow(/^This address does not exist\.$/)
  })

  it('knows its own bucket again', async () => {
    const own = world({ remote: { 'stub/a/1/v': 3 } })
    await own.places.putText(MARKER, JSON.stringify({ server: 'server-1' }))
    expect(await checkBucket(own.places, 'server-1')).toEqual({ marked: true })
  })

  it('explains the usual mistakes', () => {
    const named = (name) => Object.assign(new Error('x'), { name })
    expect(explainS3(named('InvalidAccessKeyId'))).toMatch(/not known/)
    expect(explainS3({ originalError: named('NoSuchBucket') })).toMatch(/no bucket/)
    expect(explainS3(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toMatch(/Nothing/)
    expect(explainS3(new Error('odd'))).toContain('odd')
  })
})

describe('the settings of a place', () => {
  it('are read as they were written, quotes included', () => {
    expect(parseEnvFile(`A='x y'\nB='it'\\''s'\nnot a line\n`)).toEqual({ A: 'x y', B: "it's" })
  })
  it('count a file of another size as missing', () => {
    const source = new Map([
      ['a', 1],
      ['b', 2],
    ])
    expect(
      missingIn(
        new Map([
          ['a', 1],
          ['b', 1],
        ]),
        source,
        new Set(['a', 'b'])
      )
    ).toEqual([['b', 2]])
  })
})

describe('the container that moves files', () => {
  const storage = {
    Image: 'sha256:1',
    Config: { WorkingDir: '/app', Env: ['TENANT_ID=stub', 'NODE_OPTIONS=--import=x'] },
    Mounts: [
      { Name: 'socket-storage', Destination: '/var/lib/storage' },
      { Name: 'default_service-config', Destination: '/etc/socket-config' },
    ],
    NetworkSettings: { Networks: { internal: {}, default: {} } },
  }

  it("has Storage's image and volumes, no Docker socket and no open port", () => {
    const body = buildStorageMoveContainer({
      storage,
      program: 'code',
      pass: 'copy',
      network: 'net',
    })
    expect(body.HostConfig.NetworkMode).toBe('net')
    expect(body.Image).toBe('sha256:1')
    expect(body.HostConfig.Binds).toEqual([
      'socket-storage:/var/lib/storage',
      'default_service-config:/etc/socket-config',
    ])
    expect(body.HostConfig.RestartPolicy).toEqual({ Name: 'no' })
    expect(body.HostConfig.PortBindings).toBeUndefined()
    expect(body.Env).toContain('SOCKET_STORAGE_PASS=copy')
    expect(body.Env.some((line) => line.startsWith('NODE_OPTIONS='))).toBe(false)
  })

  it('needs the compose file of this release', () => {
    const older = { ...storage, Mounts: storage.Mounts.slice(0, 1) }
    expect(() => buildStorageMoveContainer({ storage: older, program: '', pass: 'copy' })).toThrow(
      /Update docker-compose.yml/
    )
  })

  it('reports its last full line', () => {
    expect(readMoveLog('{"progress":1}\nwarning\n{"result":2}\n{"prog')).toEqual({ result: 2 })
    expect(readMoveLog('')).toBeNull()
  })
})
