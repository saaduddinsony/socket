import { beforeEach, describe, expect, it, vi } from 'vitest'

// refreshReadGroupGrants coalesces concurrent refused reads onto one per-database refresh and, inside
// a short window after a refresh finishes, refreshes again only when the schema has grown. These tests
// drive that logic with a mocked query layer, counting the refresh batches (the locked statement that
// carries pg_try_advisory_xact_lock) versus the cheap max(oid) probes.

const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }))

vi.mock('../read-only-access', () => ({
  assertReadOnlyAccess: vi.fn(async () => {}),
  ReadOnlyAccessError: class extends Error {},
}))
vi.mock('../metadata', () => ({ getProjectStack: vi.fn(), getSocketProjects: vi.fn() }))
vi.mock('../project-stack', () => ({
  ownStackRef: () => 'testdb',
  hasOwnStack: vi.fn(),
  runWithProjectStack: (_s: unknown, fn: () => unknown) => fn(),
}))
vi.mock('../query', () => ({ executeQuery }))

const isRefreshBatch = (q: string) => q.includes('pg_try_advisory_xact_lock')
const isMaxOid = (q: string) => q.includes('max(oid)')
const refreshCount = () =>
  executeQuery.mock.calls.filter(([opts]) => isRefreshBatch(opts.query)).length

// Fresh module state (the per-database maps) for each test.
async function freshModule() {
  vi.resetModules()
  return import('./login-role')
}

describe('refresh throttling and coalescing', () => {
  beforeEach(() => {
    executeQuery.mockReset()
  })

  it('coalesces concurrent refused reads onto one refresh', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    executeQuery.mockImplementation(async ({ query }: { query: string }) => {
      if (isMaxOid(query)) return { data: [{ m: 1000 }], error: undefined }
      if (isRefreshBatch(query)) {
        await gate
        return { data: [], error: undefined }
      }
      return { data: [], error: undefined }
    })
    const { refreshReadGroupGrants } = await freshModule()
    const a = refreshReadGroupGrants()
    const b = refreshReadGroupGrants()
    release()
    await Promise.all([a, b])
    // Both waited on the same refresh; only one refresh batch ran.
    expect(refreshCount()).toBe(1)
  })

  it('skips the refresh inside the window when the schema has not grown', async () => {
    executeQuery.mockImplementation(async ({ query }: { query: string }) => {
      if (isMaxOid(query)) return { data: [{ m: 1000 }], error: undefined }
      return { data: [], error: undefined }
    })
    const { refreshReadGroupGrants } = await freshModule()
    await refreshReadGroupGrants() // first: refreshes, snapshots max oid 1000
    const after = refreshCount()
    await refreshReadGroupGrants() // within the window, oid still 1000 -> skip
    expect(refreshCount()).toBe(after)
  })

  it('refreshes again inside the window when a new relation appeared', async () => {
    let oid = 1000
    executeQuery.mockImplementation(async ({ query }: { query: string }) => {
      if (isMaxOid(query)) return { data: [{ m: oid }], error: undefined }
      return { data: [], error: undefined }
    })
    const { refreshReadGroupGrants } = await freshModule()
    await refreshReadGroupGrants() // refresh #1, snapshot 1000
    oid = 1001 // a table was made a moment later
    await refreshReadGroupGrants() // within the window, 1001 > 1000 -> refresh #2
    expect(refreshCount()).toBe(2)
  })

  it('does not wedge the window after a failed refresh', async () => {
    let fail = true
    executeQuery.mockImplementation(async ({ query }: { query: string }) => {
      if (isMaxOid(query)) return { data: [{ m: 1000 }], error: undefined }
      if (isRefreshBatch(query)) {
        if (fail) return { data: undefined, error: new Error('lock timeout') }
        return { data: [], error: undefined }
      }
      return { data: [], error: undefined }
    })
    const { refreshReadGroupGrants } = await freshModule()
    await expect(refreshReadGroupGrants()).rejects.toThrow('lock timeout')
    fail = false
    // The failed attempt set no window, so the next refused read refreshes rather than skipping.
    await refreshReadGroupGrants()
    expect(refreshCount()).toBe(2)
  })
})
