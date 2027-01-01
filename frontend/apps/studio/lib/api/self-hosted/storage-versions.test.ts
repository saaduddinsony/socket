import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultStack, runWithProjectStack, type ProjectStack } from './project-stack'
import { executeQuery } from './query'
import {
  cleanPath,
  cleanRule,
  cleanVersionId,
  deleteVersion,
  fromStorageRules,
  previewRule,
  readRule,
  restoreVersion,
  RULE_ID,
  saveRule,
  setBucketStatus,
  StorageVersionsError,
  toStorageRules,
  toVersions,
  undoDelete,
  versioningAvailable,
} from './storage-versions'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))

const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'
const V3 = '33333333-3333-4333-8333-333333333333'

const stack: ProjectStack = {
  ...defaultStack(),
  apiUrl: 'http://kong:8000',
  publicUrl: 'https://api.example.com',
  serviceKey: 'service-key',
}

type Call = { method: string; path: string; body: any; headers: Record<string, string> }

/** Stands in for the Storage service. `answer` gets each call and returns [status, json]. */
function fakeStorage(answer: (call: Call) => [number, unknown]) {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        method: init.method ?? 'GET',
        path: url.replace('http://kong:8000/storage/v1', ''),
        body: init.body ? JSON.parse(init.body as string) : undefined,
        headers: (init.headers ?? {}) as Record<string, string>,
      }
      calls.push(call)
      const [status, json] = answer(call)
      return new Response(JSON.stringify(json), { status })
    })
  )
  return calls
}

const row = (version: string, archivedAt: string | null, extra: object = {}) => ({
  name: 'a/report.txt',
  version,
  metadata: { size: 8, mimetype: 'text/plain' },
  created_at: '2026-12-01T00:00:00Z',
  archived_at: archivedAt,
  is_delete_marker: false,
  ...extra,
})

const inStack = <T>(run: () => Promise<T>) => runWithProjectStack(stack, run)

beforeEach(() => vi.mocked(executeQuery).mockReset())
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('what the dashboard may send', () => {
  it('takes plain file paths only', () => {
    expect(cleanPath('a/b c/report.txt')).toBe('a/b c/report.txt')
    for (const bad of ['', '/a', 'a//b', 'a/../b', './a', 'a/', 5, undefined, 'a\u0000b']) {
      expect(() => cleanPath(bad)).toThrow(StorageVersionsError)
    }
  })

  it('takes version ids that are UUIDs only', () => {
    expect(cleanVersionId(V1.toUpperCase())).toBe(V1)
    for (const bad of ['', 'abc', `${V1}'`, `${V1}/x`, null]) {
      expect(() => cleanVersionId(bad)).toThrow(StorageVersionsError)
    }
  })

  it('takes whole numbers within what Storage accepts for a rule', () => {
    expect(cleanRule({ enabled: true, days: 30, keep: 3 })).toEqual({ enabled: true, days: 30, keep: 3 })
    expect(cleanRule({ days: 1 })).toEqual({ enabled: false, days: 1, keep: null })
    for (const bad of [
      {},
      { days: 0 },
      { days: 1.5 },
      { days: '30' },
      { days: 3651 },
      { days: 30, keep: 0 },
      { days: 30, keep: 101 },
      { days: 30, keep: 2.5 },
    ]) {
      expect(() => cleanRule(bad)).toThrow(StorageVersionsError)
    }
  })

  it('never reads "enabled" out of anything but true', () => {
    expect(cleanRule({ enabled: 'true', days: 30 }).enabled).toBe(false)
    expect(cleanRule({ enabled: 1, days: 30 }).enabled).toBe(false)
  })
})

describe('rules in the words of Storage', () => {
  it('writes one rule for the whole bucket', () => {
    expect(toStorageRules({ enabled: true, days: 30, keep: 3 })).toEqual({
      rules: [
        {
          id: RULE_ID,
          status: 'Enabled',
          filter: {},
          noncurrentVersionExpiration: { noncurrentDays: 30, newerNoncurrentVersions: 3 },
        },
      ],
    })
    const off = toStorageRules({ enabled: false, days: 7, keep: null }).rules[0]
    expect(off.status).toBe('Disabled')
    expect(off.noncurrentVersionExpiration).toEqual({ noncurrentDays: 7 })
  })

  it('reads its own rule back and counts rules set elsewhere', () => {
    const payload = {
      rules: [
        { id: 'theirs', status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 5 } },
        ...toStorageRules({ enabled: false, days: 30, keep: 2 }).rules,
      ],
    }
    expect(fromStorageRules(payload)).toEqual({ rule: { enabled: false, days: 30, keep: 2 }, others: 1 })
    expect(fromStorageRules({ rules: [] })).toEqual({ rule: null, others: 0 })
    expect(fromStorageRules(null)).toEqual({ rule: null, others: 0 })
  })

  it('does not present a rule it cannot understand as its own', () => {
    expect(fromStorageRules({ rules: [{ id: 'x', status: 'Enabled', expiration: { days: 1 } }] })).toEqual({
      rule: null,
      others: 1,
    })
  })
})

describe('the versions of a file', () => {
  it('puts the current one first, then old ones newest first, and leaves other files out', () => {
    const versions = toVersions(
      [
        row(V1, '2026-12-02T00:00:00Z'),
        row(V3, null),
        row(V2, '2026-12-05T00:00:00Z', { is_delete_marker: true, metadata: null }),
        { ...row(V1, null), name: 'a/report.txt.backup' },
      ],
      'a/report.txt'
    )
    expect(versions.map((version) => version.versionId)).toEqual([V3, V2, V1])
    expect(versions[0].isCurrent).toBe(true)
    expect(versions[1]).toMatchObject({ isDeleteMarker: true, size: null, isCurrent: false })
  })
})

describe('whether a project can keep versions', () => {
  it('says yes when Storage knows the feature, with or without a rule', async () => {
    fakeStorage(() => [404, { code: 'NoSuchLifecycleConfiguration', message: 'none' }])
    expect(await inStack(() => versioningAvailable('docs'))).toBe(true)
    fakeStorage(() => [200, { rules: [] }])
    expect(await inStack(() => versioningAvailable('docs'))).toBe(true)
  })

  it('says no when Storage runs without it', async () => {
    fakeStorage(() => [400, { code: 'FeatureNotEnabled', message: 'off' }])
    expect(await inStack(() => versioningAvailable('docs'))).toBe(false)
  })

  it('does not hide another failure behind a yes or a no', async () => {
    fakeStorage(() => [404, { code: 'NoSuchBucket', message: 'Bucket not found' }])
    await expect(inStack(() => versioningAvailable('nope'))).rejects.toThrow('Bucket not found')
  })
})

describe('switching a bucket', () => {
  it('sends the visibility the bucket already has', async () => {
    const calls = fakeStorage((call) =>
      call.method === 'GET' ? [200, { public: true, versioning_status: 'ENABLED' }] : [200, {}]
    )
    await inStack(() => setBucketStatus('docs', 'ENABLED'))
    const put = calls.find((call) => call.method === 'PUT')!
    expect(put.path).toBe('/bucket/docs')
    expect(put.body).toEqual({ public: true, versioning_status: 'ENABLED' })
    expect(put.headers.Authorization).toBe('Bearer service-key')
  })

  it('refuses any status but on and paused', async () => {
    const calls = fakeStorage(() => [200, {}])
    for (const bad of ['DISABLED', 'enabled', undefined, { $ne: 1 }]) {
      await expect(inStack(() => setBucketStatus('docs', bad))).rejects.toThrow(StorageVersionsError)
    }
    expect(calls).toHaveLength(0)
  })
})

describe('restoring a version', () => {
  const answer =
    (status: string, rows: object[]) =>
    (call: Call): [number, unknown] => {
      if (call.method === 'GET') return [200, { public: false, versioning_status: status }]
      if (call.path.startsWith('/object/list-v2/')) return [200, { objects: rows }]
      return [200, {}]
    }

  it('copies the old version onto its own path and deletes nothing', async () => {
    const calls = fakeStorage(answer('ENABLED', [row(V2, null), row(V1, '2026-12-02T00:00:00Z')]))
    await inStack(() => restoreVersion('docs', 'a/report.txt', V1))
    const writes = calls.filter((call) => !call.path.startsWith('/object/list-v2/') && call.method !== 'GET')
    expect(writes).toHaveLength(1)
    expect(writes[0].path).toBe('/object/copy')
    expect(writes[0].headers['x-upsert']).toBe('true')
    expect(writes[0].body).toEqual({
      bucketId: 'docs',
      sourceKey: 'a/report.txt',
      destinationKey: 'a/report.txt',
      sourceVersionId: V1,
    })
  })

  it('refuses while the bucket is paused, when the current content could be overwritten', async () => {
    const calls = fakeStorage(answer('SUSPENDED', [row(V2, null), row(V1, '2026-12-02T00:00:00Z')]))
    await expect(inStack(() => restoreVersion('docs', 'a/report.txt', V1))).rejects.toMatchObject({
      code: 'VersioningPaused',
    })
    expect(calls.some((call) => call.path === '/object/copy')).toBe(false)
  })

  it('refuses a version that is gone, current, or only marks a delete', async () => {
    const rows = [row(V2, null), row(V1, '2026-12-02T00:00:00Z', { is_delete_marker: true })]
    const calls = fakeStorage(answer('ENABLED', rows))
    await expect(inStack(() => restoreVersion('docs', 'a/report.txt', V3))).rejects.toMatchObject({ status: 404 })
    await expect(inStack(() => restoreVersion('docs', 'a/report.txt', V2))).rejects.toThrow('current one already')
    await expect(inStack(() => restoreVersion('docs', 'a/report.txt', V1))).rejects.toThrow('marks a delete')
    expect(calls.some((call) => call.path === '/object/copy')).toBe(false)
  })
})

describe('deleting one version', () => {
  it('removes exactly the version asked for', async () => {
    const calls = fakeStorage((call) =>
      call.method === 'POST' ? [200, { objects: [row(V2, null), row(V1, '2026-12-02T00:00:00Z')] }] : [200, {}]
    )
    await inStack(() => deleteVersion('docs', 'a/report.txt', V1))
    const deletes = calls.filter((call) => call.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0].path).toBe(`/object/docs/a/report.txt?versionId=${V1}`)
  })

  it('never deletes the current content of a file', async () => {
    const calls = fakeStorage((call) =>
      call.method === 'POST' ? [200, { objects: [row(V2, null), row(V1, '2026-12-02T00:00:00Z')] }] : [200, {}]
    )
    await expect(inStack(() => deleteVersion('docs', 'a/report.txt', V2))).rejects.toThrow('current version')
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
  })

  it('never sends a delete without a version id', async () => {
    const calls = fakeStorage(() => [200, { objects: [] }])
    await expect(inStack(() => deleteVersion('docs', 'a/report.txt', V1))).rejects.toMatchObject({ status: 404 })
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
  })
})

describe('bringing a deleted file back', () => {
  it('removes the entry that says deleted, and only that', async () => {
    const rows = [row(V2, null, { is_delete_marker: true, metadata: null }), row(V1, '2026-12-02T00:00:00Z')]
    const calls = fakeStorage((call) => (call.method === 'POST' ? [200, { objects: rows }] : [200, {}]))
    await inStack(() => undoDelete('docs', 'a/report.txt', V2))
    const deletes = calls.filter((call) => call.method === 'DELETE')
    expect(deletes.map((call) => call.path)).toEqual([`/object/docs/a/report.txt?versionId=${V2}`])
  })

  it('refuses when the id is real content, which would delete a version', async () => {
    const rows = [row(V2, null), row(V1, '2026-12-02T00:00:00Z')]
    const calls = fakeStorage((call) => (call.method === 'POST' ? [200, { objects: rows }] : [200, {}]))
    for (const id of [V1, V2, V3]) {
      await expect(inStack(() => undoDelete('docs', 'a/report.txt', id))).rejects.toMatchObject({ code: 'NotDeleted' })
    }
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
  })
})

describe('the clean-up rule', () => {
  it('reads "no rule" as no rule', async () => {
    fakeStorage(() => [404, { code: 'NoSuchLifecycleConfiguration', message: 'none' }])
    expect(await inStack(() => readRule('docs'))).toEqual({ rule: null, others: 0 })
  })

  it('does not save over rules set elsewhere unless told to', async () => {
    const theirs = { id: 'a', status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 5 } }
    const more = { ...theirs, id: 'b' }
    const calls = fakeStorage((call) => (call.method === 'GET' ? [200, { rules: [theirs, more] }] : [200, {}]))
    const rule = { enabled: true, days: 30, keep: 3 }
    await expect(inStack(() => saveRule('docs', rule, false))).rejects.toMatchObject({ code: 'OtherRules' })
    expect(calls.some((call) => call.method === 'PUT')).toBe(false)
    await inStack(() => saveRule('docs', rule, true))
    expect(calls.find((call) => call.method === 'PUT')!.body).toEqual(toStorageRules(rule))
  })

  it('previews with a read-only query and bound values', async () => {
    vi.mocked(executeQuery)
      .mockResolvedValueOnce({
        data: [{ versions: '4', markers: '1', bytes: '2048', files: '2', total_versions: '9', total_bytes: '9000' }],
        error: undefined,
      })
      .mockResolvedValueOnce({ data: [{ name: 'a/report.txt', versions: '3', bytes: '1500' }], error: undefined })
    const preview = await inStack(() => previewRule("docs'; drop table x; --", { enabled: true, days: 30, keep: 2 }))
    expect(preview).toEqual({
      versions: 4,
      deleteMarkers: 1,
      bytes: 2048,
      files: 2,
      examples: [{ path: 'a/report.txt', versions: 3, bytes: 1500 }],
      totalVersions: 9,
      totalBytes: 9000,
    })
    for (const [options] of vi.mocked(executeQuery).mock.calls) {
      expect(options.readOnly).toBe(true)
      expect(options.parameters).toEqual(["docs'; drop table x; --", 30, 2])
      expect(options.query).not.toContain('drop table')
      expect(options.query).not.toMatch(/\b(delete|update|insert)\b/i)
    }
  })
})
