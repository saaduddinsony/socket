import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { fileTarget, mirrorFiles, objectUrl } from './remote-files.mjs'
import { assertRemoteCan, buildBackupJob, checkBackupJobRequest, remoteTarget } from './spec.mjs'

const file = (name, version = 'v1', bucket = 'files') => ({ bucket, name, version, size: 3 })
/** Stands in for the project's Storage service. `null` is a service that fails. */
function storage(objects) {
  const asked = []
  const fetchFile = async (url, { headers }) => {
    const { pathname } = new URL(url)
    asked.push(pathname)
    if (headers.Authorization !== 'Bearer key') return new Response('', { status: 403 })
    const body = objects[decodeURIComponent(pathname)]
    if (body === undefined) return new Response('not found', { status: 400 })
    return new Response(body ?? '', { status: body === null ? 500 : 200 })
  }
  return { base: 'http://storage:5000', key: 'key', fetchFile, asked }
}
const folder = () => mkdtemp(path.join(os.tmpdir(), 'mirror-'))

describe('where a file goes', () => {
  it('is laid out like the volume', () => {
    expect(fileTarget('/r', file('a/b.png'))).toEqual({
      relative: 'files/a/b.png/v1',
      target: '/r/files/a/b.png/v1',
    })
  })

  it('never leaves its folder, whatever the rows of the database say', () => {
    for (const bad of [
      file('../../../../auth-config/x'),
      file('a/../../b'),
      file('a//b'),
      file('./a'),
      file('a', '../v'),
      file('a', 'v/x'),
      file('a', 'v', '..'),
      file('a', 'v', 'b/c'),
      file('a\0b'),
      file(''),
      file(null),
      file('x'.repeat(300)),
    ])
      expect(fileTarget('/r', bad), JSON.stringify(bad)).toBeNull()
  })

  it('asks for a name with every special character escaped', () => {
    // The current file would otherwise be saved in place of the old version
    expect(objectUrl('http://s:5000', { bucket: 'files', name: 'a.txt', version: 'v 1', old: true })).toBe(
      'http://s:5000/object/files/a.txt?versionId=v%201'
    )
    expect(objectUrl('http://s:5000/', file('a b/ü?#.txt'))).toBe(
      'http://s:5000/object/files/a%20b/%C3%BC%3F%23.txt'
    )
  })
})

describe('bringing files here', () => {
  it('fetches what is new, keeps what is here and removes what is gone', async () => {
    const root = await folder()
    await mkdir(path.join(root, 'files/old.txt'), { recursive: true })
    await writeFile(path.join(root, 'files/old.txt/v1'), 'old')
    await mkdir(path.join(root, 'files/same.txt'), { recursive: true })
    await writeFile(path.join(root, 'files/same.txt/v1'), 'same')
    const { asked, ...from } = storage({ '/object/files/new dir/new.txt': 'new' })
    const result = await mirrorFiles({
      ...from,
      root,
      files: [file('same.txt'), file('new dir/new.txt', 'v7'), file('../evil')],
    })
    expect(result).toEqual({ fetched: 1, unknown: ['files/../evil'] })
    expect(asked).toHaveLength(1)
    expect(await readFile(path.join(root, 'files/new dir/new.txt/v7'), 'utf8')).toBe('new')
    expect((await readdir(path.join(root, 'files'))).sort()).toEqual(['new dir', 'same.txt'])
  })

  it('goes on when a file was deleted in between, and stops at any other failure', async () => {
    const { asked: _none, ...gone } = storage({})
    expect((await mirrorFiles({ ...gone, root: await folder(), files: [file('a')] })).fetched).toBe(0)
    const { asked: _some, ...broken } = storage({ '/object/files/a': null })
    await expect(
      mirrorFiles({ ...broken, root: await folder(), files: [file('a')] })
    ).rejects.toThrow('files/a could not be read from the joined server (500)')
  })

  it('checks the room first', async () => {
    const { asked, ...from } = storage({ '/object/files/a': 'x' })
    await expect(
      mirrorFiles({
        ...from,
        root: await folder(),
        files: [file('a')],
        assertRoom: async (bytes) => {
          throw new Error(`no room for ${bytes}`)
        },
      })
    ).rejects.toThrow('no room for 3')
    expect(asked).toHaveLength(0)
  })
})

describe('a backup worker for a project on a joined server', () => {
  const secrets = Object.fromEntries(
    ['dbPassword', 'jwtSecret', 'anonKey', 'serviceRoleKey'].map((name) => [name, `${name}-0123456789`])
  )
  const names = { db: 'socket-abcdef-db', storage: 'socket-abcdef-storage' }
  const build = (job, input = {}) =>
    buildBackupJob({
      job: checkBackupJobRequest(job),
      prefix: 'default-',
      self: { Image: 'img', HostConfig: {} },
      studio: {
        Config: { Env: ['SOCKET_BACKUP_DIR=/app/backups'] },
        Mounts: [{ Type: 'volume', Destination: '/app/backups', Name: 'backups' }],
      },
      network: 'net',
      source: null,
      ...input,
    })

  it('asks the stand-in, keeps the files with the backups and gets no volume of its own', () => {
    const body = build({ type: 'backup', ref: 'abcdef' }, { target: remoteTarget({ names, secrets }) })
    expect(body.Env).toContain('PGHOST=socket-abcdef-db')
    expect(body.Env).toContain('SOCKET_JOB_REMOTE_STORAGE=http://socket-abcdef-storage:5000')
    expect(body.Env).toContain('SOCKET_JOB_STORAGE=/backups/projects/abcdef/files')
    expect(body.HostConfig.Binds).toEqual(['backups:/backups'])
  })

  it('restores its files into a new project from the same folder', () => {
    const target = {
      db: { Name: '/socket-newone-db', Config: { Env: [] }, Mounts: [] },
      storage: { Config: { Env: [] }, Mounts: [{ Type: 'volume', Destination: '/var/lib/storage', Name: 'new-files' }] },
    }
    const body = build(
      { type: 'restore', ref: 'newone', fromRef: 'abcdef', backup: 'socket-20270101T000000Z-manual.dump' },
      { target, source: remoteTarget({ names, secrets }) }
    )
    expect(body.Env).toContain('SOCKET_JOB_SOURCE_STORAGE=/backups/projects/abcdef/files')
    expect(body.Env.some((line) => line.startsWith('SOCKET_JOB_REMOTE_STORAGE'))).toBe(false)
  })

  it('refuses what needs the containers themselves', () => {
    for (const type of ['restore', 'undo', 'pitr-on', 'pitr-tick']) expect(() => assertRemoteCan(type)).toThrow()
    for (const type of ['backup', 'delete', 'offsite-list']) expect(() => assertRemoteCan(type)).not.toThrow()
  })

  it('refuses passwords that could add a setting', () => {
    expect(() => remoteTarget({ names, secrets: { ...secrets, jwtSecret: 'a\nPGHOST=elsewhere-long' } })).toThrow('jwtSecret')
    expect(() => remoteTarget({ names, secrets: {} })).toThrow('missing')
  })
})
