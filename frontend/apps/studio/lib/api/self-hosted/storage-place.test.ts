import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProvisionerError, runWithProjectStack } from './project-stack'
import { readServiceFile, removeServiceFile, writeServiceFile } from './service-config'
import {
  changeAccessKey,
  checkS3,
  clearLocalCopy,
  getStorageLocation,
  parseS3Input,
  placeValues,
  startMove,
  syncStoragePlace,
} from './storage-place'

const helper = vi.hoisted(() => vi.fn())
const settings = vi.hoisted(() => new Map<string, unknown>())
const lookup = vi.hoisted(() => async (name: string) => [
  { address: name.startsWith('inside') ? '10.0.0.7' : '203.0.113.9', family: 4 },
])
vi.mock('node:dns/promises', () => ({ lookup, default: { lookup } }))
vi.mock('./project-stack', async (original) => ({
  ...(await original<typeof import('./project-stack')>()),
  callProvisioner: helper,
}))
vi.mock('./project-settings', async (original) => ({
  ...(await original<typeof import('./project-settings')>()),
  getProjectSetting: async (_ref: string, key: string) => settings.get(key),
  setProjectSetting: async (_ref: string, key: string, value: unknown) =>
    void settings.set(key, structuredClone(value)),
}))

const input = {
  endpoint: 'https://s3.example.com',
  region: 'eu-1',
  bucket: 'files',
  pathStyle: true,
  accessKey: 'AKEXAMPLE',
  secretKey: 'example-secret',
}
let dir: string
let job: Record<string, unknown>
const text = (name: string) => readFileSync(path.join(dir, `${name}.env`), 'utf8')
const starts = () => helper.mock.calls.filter(([m]) => m === 'POST').map(([, p, b]) => [p, b])
const place = (server = 'server-1') => placeValues(parseS3Input(input), server)

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'storage-place-'))
  vi.stubEnv('SOCKET_SERVICE_CONFIG_DIR', dir)
  vi.stubEnv('AUTH_JWT_SECRET', 'a-test-secret-of-some-length')
  settings.clear()
  job = { state: 'idle' }
  helper.mockReset().mockImplementation(async () => job)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true })
})

describe('what the form sends', () => {
  it('uses the address of Amazon when none is given', () => {
    const parsed = parseS3Input({ ...input, endpoint: '' })
    expect(parsed.endpoint).toBe('https://s3.eu-1.amazonaws.com')
    // Amazon gets the newer checksums, other services the plain ones
    expect(placeValues(parsed, 's')).not.toHaveProperty('STORAGE_S3_REQUEST_CHECKSUM_CALCULATION')
    expect(place()).toHaveProperty('STORAGE_S3_REQUEST_CHECKSUM_CALCULATION', 'WHEN_REQUIRED')
  })

  it.each([
    [{ endpoint: 'ftp://s3.example.com' }, /starts with https/],
    [{ endpoint: 'https://user:pass@s3.example.com' }, /starts with https/],
    [{ endpoint: 'https://s3.example.com/files' }, /without the bucket/],
    [{ bucket: '../files' }, /bucket name/],
    [{ region: "eu'; id" }, /region/],
    [{ accessKey: '' }, /access key is missing/],
    [{ secretKey: 'a\nb' }, /secret key is not valid/],
  ])('refuses %o', (change, message) => {
    expect(() => parseS3Input({ ...input, ...change })).toThrow(message)
  })
})

describe('moving files', () => {
  it('writes the new place next to the one in use and changes nothing yet', async () => {
    await checkS3(input)
    expect(text('storage-place.next')).toContain("STORAGE_S3_BUCKET='files'")
    expect(() => text('storage-place')).toThrow(/ENOENT/)
    expect(starts()).toEqual([['/storage-files', { start: 'check' }]])
  })

  it('takes over a bucket only when the person said so', async () => {
    await checkS3({ ...input, takeOver: 'yes' })
    expect(text('storage-place.next')).not.toContain('TAKE_OVER')
    await checkS3({ ...input, takeOver: true })
    expect(text('storage-place.next')).toContain("SOCKET_STORAGE_TAKE_OVER='yes'")
  })

  it('never shows the secret key', async () => {
    await checkS3(input)
    writeServiceFile('storage-place', place())
    expect(JSON.stringify(await getStorageLocation())).not.toContain('example-secret')
  })

  it('needs a checked bucket, and one place at a time', async () => {
    await expect(startMove('s3')).rejects.toThrow(/Check the connection/)
    await expect(startMove('here')).rejects.toThrow(/on this server already/)
    await expect(clearLocalCopy()).rejects.toThrow(/only on this server/)
    writeServiceFile('storage-place', place())
    await expect(checkS3(input)).rejects.toThrow(/Move them back/)
    await expect(startMove('s3')).rejects.toThrow(/in an S3 bucket already/)
    expect(starts()).toEqual([])
  })

  it('does not start a second move', async () => {
    job = { state: 'running' }
    await expect(checkS3(input)).rejects.toThrow(/already/)
  })

  it('keeps one ID for this server whatever bucket it tries', async () => {
    await checkS3(input)
    const id = /SERVER_ID='([^']+)'/.exec(text('storage-place.next'))![1]
    await checkS3({ ...input, bucket: 'other' })
    expect(text('storage-place.next')).toContain(id)
  })

  it('knows its own bucket again after the files were moved back', async () => {
    writeServiceFile('storage-place', place())
    await startMove('here')
    // What the helper does at the end of a move
    writeServiceFile('storage-place', readServiceFile('storage-place.next')!)
    removeServiceFile('storage-place.next')
    await syncStoragePlace()
    await checkS3(input)
    expect(text('storage-place.next')).toContain("SOCKET_STORAGE_SERVER_ID='server-1'")
    // Also when the volume with the settings was lost since
    removeServiceFile('storage-place')
    removeServiceFile('storage-place.next')
    await checkS3(input)
    expect(text('storage-place.next')).toContain("SOCKET_STORAGE_SERVER_ID='server-1'")
  })

  it('works through the helper for a project with a stack of its own', async () => {
    const files: Record<string, string> = {}
    helper.mockImplementation(async (method, address, body) => {
      if (!address.endsWith('/storage-settings')) return job
      if (method === 'POST') Object.assign(files, body.files)
      return { files }
    })
    const stack = { kind: 'stack', ref: 'abcd', services: {} } as never
    await runWithProjectStack(stack, async () => {
      await checkS3(input)
      expect(files['storage-place.next']).toContain("STORAGE_S3_BUCKET='files'")
      expect(starts().at(-1)).toEqual(['/projects/abcd/storage-files', { start: 'check' }])
      expect(await getStorageLocation()).toMatchObject({ available: true, s3: null, next: { bucket: 'files' } })
      // The scheduler finds the project by this
      expect(settings.get('storage_place')).toMatchObject({ kind: 'file' })
      // Inside the server, services of others answer without encryption
      for (const endpoint of ['http://db:5432', 'http://s3.example.com']) {
        await expect(checkS3({ ...input, endpoint })).rejects.toThrow(/https/)
      }
      for (const endpoint of ['http://127.0.0.1:3002', 'http://169.254.169.254', 'https://[::1]']) {
        await expect(checkS3({ ...input, endpoint })).rejects.toThrow(/server itself/)
      }
      for (const endpoint of ['https://inside.example.com', 'http://10.0.0.7:9000']) {
        await expect(checkS3({ ...input, endpoint })).rejects.toThrow(/private network/)
      }
      // The switch, as the helper makes it
      files['storage-place'] = files['storage-place.next']
      expect(await syncStoragePlace()).toBe(true)
      expect(settings.get('storage_place')).toMatchObject({ kind: 's3', bucket: 'files' })
      expect(await syncStoragePlace()).toBe(false)
    })
    expect(() => text('storage-place.next')).toThrow(/ENOENT/)
  })

  it('is not for a project on a joined server', async () => {
    const stack = { kind: 'stack', ref: 'abcd', serverId: 'srv_1' } as never
    expect(await runWithProjectStack(stack, getStorageLocation)).toMatchObject({ available: false })
    await expect(runWithProjectStack(stack, () => checkS3(input))).rejects.toThrow(/joined server/)
  })

  it('says so when the helper is from an older release', async () => {
    helper.mockRejectedValue(new ProvisionerError(404, 'Not found'))
    expect(await getStorageLocation()).toEqual({ available: false, reason: 'Not found' })
  })
})

describe('another access key', () => {
  it('is used only after it worked', async () => {
    writeServiceFile('storage-place', place())
    job = { state: 'idle' }
    helper.mockImplementation(async (method, _path, body) => {
      if (method === 'POST' && body) job = { state: 'failed', error: 'The access key is not known' }
      const answer = job
      job = { ...job }
      return answer
    })
    await expect(changeAccessKey({ accessKey: 'NEW', secretKey: 'new' }, 0)).rejects.toThrow(
      /not known/
    )
    expect(text('storage-place')).toContain('AKEXAMPLE')
    expect(() => text('storage-place.next')).toThrow(/ENOENT/)
  })

  it('goes to the same bucket, whatever else is sent', async () => {
    writeServiceFile('storage-place', place())
    helper.mockImplementation(async (method, _path, body) => {
      if (method === 'POST' && body) job = { state: 'done' }
      return job
    })
    await changeAccessKey(
      { accessKey: 'NEW', secretKey: 'new', endpoint: 'https://evil.example' },
      0
    )
    expect(text('storage-place')).toContain("AWS_ACCESS_KEY_ID='NEW'")
    expect(text('storage-place')).toContain('https://s3.example.com')
    expect(starts().at(-1)?.[0]).toBe('/services/storage/restart')
  })
})

describe('keeping the place after a redeploy', () => {
  it('asks nobody while files have never been moved', async () => {
    expect(await syncStoragePlace()).toBe(false)
    expect(helper).not.toHaveBeenCalled()
  })

  it('remembers the place in use, with the secret sealed', async () => {
    writeServiceFile('storage-place', place())
    expect(await syncStoragePlace()).toBe(true)
    expect(JSON.stringify(settings.get('storage_place'))).not.toContain('example-secret')
    expect(await syncStoragePlace()).toBe(false)
  })

  it('moves back to S3 when the volume with the settings was lost', async () => {
    writeServiceFile('storage-place', place())
    await syncStoragePlace()
    removeServiceFile('storage-place')
    const now = Date.now()
    expect(await syncStoragePlace(now)).toBe(true)
    expect(text('storage-place.next')).toContain('example-secret')
    expect(text('storage-place.next')).toContain('server-1')
    expect(starts()).toEqual([['/storage-files', { start: 'move' }]])
    // A move that fails is not tried again every minute
    expect(await syncStoragePlace(now + 60_000)).toBe(false)
    expect(await syncStoragePlace(now + 6 * 60_000)).toBe(true)
  })

  it('goes by what Storage really uses after an older database was restored', async () => {
    writeServiceFile('storage-place', place())
    settings.set('storage_place', { kind: 'file' })
    await syncStoragePlace()
    expect(settings.get('storage_place')).toMatchObject({ kind: 's3', bucket: 'files' })
    writeServiceFile('storage-place', { STORAGE_BACKEND: 'file' })
    await syncStoragePlace()
    expect(settings.get('storage_place')).toEqual({ kind: 'file' })
    expect(starts()).toEqual([])
  })
})
