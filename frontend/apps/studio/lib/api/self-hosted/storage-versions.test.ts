import { beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultStack, runWithProjectStack } from './project-stack'
import { executeQuery } from './query'
import {
  cleanUpCutoff,
  fromLifecycleConfiguration,
  getBucketVersions,
  listDeletedFiles,
  listFileVersions,
  parseCleanUpRule,
  previewCleanUp,
  removeVersion,
  RESTORE_WHILE_PAUSED,
  restoreVersion,
  setVersioning,
  toLifecycleConfiguration,
} from './storage-versions'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))
const query = vi.mocked(executeQuery)
const request = vi.fn()

const stack = {
  ...defaultStack(),
  apiUrl: 'http://kong:8000',
  serviceKey: 'the-service-key',
}
const inProject = <T>(fn: () => T) => runWithProjectStack(stack, fn)
const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
const calls = () => request.mock.calls.map(([url, init]) => `${init.method} ${url}`)

beforeEach(() => {
  query.mockReset()
  request.mockReset()
  vi.stubGlobal('fetch', request)
})

describe('a clean-up rule', () => {
  it('takes days, and how many versions to keep', () => {
    expect(parseCleanUpRule({ days: '30', keep: '5' })).toEqual({
      days: 30,
      keep: 5,
    })
    expect(parseCleanUpRule({ days: 1 })).toEqual({ days: 1, keep: 0 })
  })

  it('refuses everything that is not a plain whole number in range', () => {
    for (const days of ['0', 0, -1, '1.5', '1e3', '', undefined, null, '99999', [30], 'Infinity']) {
      expect(() => parseCleanUpRule({ days }), String(days)).toThrow(/Days/)
    }
    for (const keep of [-1, '101', '2.5', null, 'all']) {
      expect(() => parseCleanUpRule({ days: 30, keep }), String(keep)).toThrow(/versions to keep/)
    }
  })

  it('becomes one Storage rule and reads back the same', () => {
    for (const rule of [
      { days: 30, keep: 0 },
      { days: 7, keep: 100 },
    ]) {
      expect(fromLifecycleConfiguration(toLifecycleConfiguration(rule))).toEqual({
        rule,
        other: false,
      })
    }
    // 0 is not a number Storage accepts for this field
    expect(toLifecycleConfiguration({ days: 30, keep: 0 }).rules[0]).toEqual({
      id: 'socket-clean-up',
      status: 'Enabled',
      filter: {},
      noncurrentVersionExpiration: { noncurrentDays: 30 },
    })
  })

  it('never shows rules it does not understand as "no rule"', () => {
    const [enabled] = toLifecycleConfiguration({ days: 30, keep: 0 }).rules
    expect(fromLifecycleConfiguration({ rules: [enabled, enabled] }).other).toBe(true)
    expect(
      fromLifecycleConfiguration({
        rules: [{ ...enabled, status: 'Disabled' }],
      }).other
    ).toBe(true)
    expect(
      fromLifecycleConfiguration({
        rules: [{ ...enabled, abortIncompleteMultipartUpload: {} }],
      }).other
    ).toBe(true)
    expect(fromLifecycleConfiguration(null)).toEqual({
      rule: null,
      other: false,
    })
  })

  it('counts whole days in UTC, as Storage does', () => {
    expect(cleanUpCutoff(new Date('2026-12-27T23:59:59.999Z'), 1)).toBe('2026-12-26T00:00:00.000Z')
    expect(cleanUpCutoff(new Date('2026-12-27T00:00:00.000Z'), 30)).toBe('2026-11-27T00:00:00.000Z')
  })

  it('previews without asking Storage to do anything', async () => {
    query.mockResolvedValue({
      data: [{ versions: 3, bytes: '4096', last_copies: 1 }],
      error: undefined,
    } as any)
    await expect(inProject(() => previewCleanUp('files', { days: 30, keep: 2 }))).resolves.toEqual({
      versions: 3,
      bytes: 4096,
      lastCopies: 1,
    })
    expect(query.mock.calls[0][0].parameters?.[0]).toBe('files')
    expect(query.mock.calls[0][0].parameters?.[2]).toBe(2)
    expect(query.mock.calls[0][0].query).not.toMatch(/\b(delete|update|insert)\b/i)
    expect(request).not.toHaveBeenCalled()
  })
})

describe('a bucket', () => {
  it('says so when the Storage service was started without versions', async () => {
    request
      .mockResolvedValueOnce(answer({ id: 'files', versioning_status: 'DISABLED' }))
      .mockResolvedValueOnce(answer({ code: 'FeatureNotEnabled' }, 409))
    const versions = await inProject(() => getBucketVersions('files'))
    expect(versions.available).toBe(false)
    expect(versions.reason).toMatch(/before old versions of files were available/)
    expect(query).not.toHaveBeenCalled()
  })

  it('reports what it holds, and no rule as no rule', async () => {
    request
      .mockResolvedValueOnce(answer({ id: 'files', versioning_status: 'ENABLED' }))
      .mockResolvedValueOnce(answer({ code: 'NoSuchLifecycleConfiguration' }, 404))
    query.mockResolvedValue({
      data: [{ versions: 2, bytes: '10', deleted: 1 }],
      error: undefined,
    } as any)
    await expect(inProject(() => getBucketVersions('files'))).resolves.toMatchObject({
      available: true,
      status: 'ENABLED',
      rule: null,
      otherRules: false,
      oldVersions: { count: 2, bytes: 10 },
      deletedFiles: 1,
    })
  })

  it('asks Storage as the service role of its own project', async () => {
    request.mockResolvedValue(answer({ message: 'Successfully updated' }))
    await inProject(() => setVersioning('my files', true))
    const [url, init] = request.mock.calls[0]
    expect(url).toBe('http://kong:8000/storage/v1/bucket/my%20files')
    expect(init.headers.Authorization).toBe('Bearer the-service-key')
    expect(JSON.parse(init.body)).toEqual({ versioning_status: 'ENABLED' })
  })

  it('leaves a bucket that never kept versions alone when asked to pause', async () => {
    request.mockResolvedValueOnce(answer({ versioning_status: 'DISABLED' }))
    await inProject(() => setVersioning('files', false))
    expect(calls()).toEqual(['GET http://kong:8000/storage/v1/bucket/files'])
    await expect(inProject(() => setVersioning('files', 'yes'))).rejects.toThrow(/true or false/)
  })
})

describe('restoring', () => {
  const found = (row: object | undefined) =>
    query.mockResolvedValue({
      data: row ? [row] : [],
      error: undefined,
    } as any)

  it('copies the old version on top, so the current copy stays as an old version', async () => {
    request
      .mockResolvedValueOnce(answer({ versioning_status: 'ENABLED' }))
      .mockResolvedValueOnce(answer({ Key: 'files/a.txt' }))
    found({ archived_at: '2026-12-26', is_delete_marker: false })
    await inProject(() => restoreVersion('files', 'dir/a.txt', 'v1'))
    expect(calls()[1]).toBe('POST http://kong:8000/storage/v1/object/copy')
    const init = request.mock.calls[1][1]
    expect(init.headers['x-upsert']).toBe('true')
    expect(JSON.parse(init.body)).toMatchObject({
      sourceKey: 'dir/a.txt',
      destinationKey: 'dir/a.txt',
      sourceVersionId: 'v1',
    })
  })

  it('is refused while versions are paused: it would replace the current file for good', async () => {
    request.mockResolvedValueOnce(answer({ versioning_status: 'SUSPENDED' }))
    await expect(inProject(() => restoreVersion('files', 'a.txt', 'v1'))).rejects.toThrow(
      RESTORE_WHILE_PAUSED
    )
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('refuses a deletion entry, the current copy and a version that is gone', async () => {
    for (const [row, message] of [
      [{ archived_at: 'x', is_delete_marker: true }, /holds no copy/],
      [{ archived_at: null, is_delete_marker: false }, /is the current one/],
      [undefined, /no longer exists/],
    ] as const) {
      request.mockResolvedValueOnce(answer({ versioning_status: 'ENABLED' }))
      found(row)
      await expect(inProject(() => restoreVersion('files', 'a.txt', 'v1'))).rejects.toThrow(message)
    }
    expect(calls().every((call) => call.startsWith('GET'))).toBe(true)
  })

  it('removes an old version by its ID and never the current copy', async () => {
    found({ archived_at: 'x', is_delete_marker: false })
    request.mockResolvedValueOnce(answer({}))
    await inProject(() => removeVersion('files', 'a b/ü?.txt', 'v1'))
    expect(calls()).toEqual([
      'DELETE http://kong:8000/storage/v1/object/files/a%20b/%C3%BC%3F.txt?versionId=v1',
    ])
    found({ archived_at: null, is_delete_marker: false })
    await expect(inProject(() => removeVersion('files', 'a.txt', 'v2'))).rejects.toThrow(
      /current one/
    )
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('lists', () => {
  it('marks the current copy and deletions', async () => {
    query.mockResolvedValue({
      data: [
        {
          version: 'v3',
          size: '3',
          mimetype: 'a/b',
          created_at: 'c3',
          archived_at: null,
          is_delete_marker: false,
        },
        {
          version: 'v2',
          size: null,
          mimetype: null,
          created_at: 'c2',
          archived_at: 'r2',
          is_delete_marker: true,
        },
      ],
      error: undefined,
    } as any)
    const { versions, more } = await inProject(() => listFileVersions('files', 'a.txt'))
    expect(more).toBe(false)
    expect(versions.map(({ current, deletion, size }) => [current, deletion, size])).toEqual([
      [true, false, 3],
      [false, true, null],
    ])
  })

  it('pages deleted files by name', async () => {
    const page = Array.from({ length: 51 }, (_, i) => ({
      name: `f${String(i).padStart(2, '0')}`,
      deleted_at: 'd',
      version: i === 0 ? null : 'v',
      size: '1',
    }))
    query.mockResolvedValue({ data: page, error: undefined } as any)
    const { files, next } = await inProject(() => listDeletedFiles('files', { search: "x'%" }))
    expect(files).toHaveLength(50)
    expect(next).toBe('f49')
    expect(files[0].versionId).toBeNull()
    expect(query.mock.calls[0][0].parameters).toEqual(['files', '', "x'%"])
  })
})
