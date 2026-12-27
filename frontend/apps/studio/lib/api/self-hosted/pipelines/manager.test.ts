import { beforeEach, describe, expect, it, vi } from 'vitest'

import { executeQuery } from '../query'
import { isOverLimit, runnerOf, syncPipelines, withStoppedPipeline } from './manager'
import { slotName } from './source'
import { getRow, listRows, updateRow, type PipelineRow } from './store'

const MB = 1024 * 1024
vi.mock('../metadata', () => ({
  getProjectStack: async (ref: string) => ({ ref: 'default', kind: 'default', asked: ref }),
  isProjectStackPaused: () => false,
}))
vi.mock('../project-stack', () => ({
  runWithDefaultStack: (run: () => unknown) => run(),
  runWithProjectStack: (_: unknown, run: () => unknown) => run(),
}))
vi.mock('../query', () => ({ executeQuery: vi.fn() }))
vi.mock('./store', () => ({
  listRows: vi.fn(),
  getRow: vi.fn(),
  updateRow: vi.fn(),
  configOf: () => ({ kind: 'http' }),
}))
vi.mock('./runner', () => ({
  describeError: String,
  PipelineRunner: class {
    row: PipelineRow
    stop = vi.fn(async () => {})
    start = vi.fn()
    waitingBytes = null
    constructor({ row }: { row: PipelineRow }) {
      this.row = row
    }
  },
}))

const id = (n: number) => `${n}`.repeat(8) + '-1111-4111-8111-111111111111'
const row = (n: number, more: Partial<PipelineRow> = {}) =>
  ({
    id: id(n),
    project_ref: 'default',
    max_wal_mb: 256,
    enabled: true,
    phase: 'active',
    ...more,
  }) as PipelineRow

let slots: { slot_name: string; bytes: string; elsewhere?: boolean }[] = []
let projects: { own: boolean; removed: boolean }[] | Error = []
const dropped = () =>
  vi
    .mocked(executeQuery)
    .mock.calls.filter(([{ query }]) => query.includes('pg_drop_replication_slot'))
    .flatMap(([{ parameters }]) => parameters![0] as string[])

const given = (rows: PipelineRow[]) => {
  vi.mocked(listRows).mockResolvedValue(rows)
  vi.mocked(getRow).mockImplementation(async (wanted) => rows.find((r) => r.id === wanted) ?? null)
}

beforeEach(async () => {
  given([])
  slots = []
  projects = []
  vi.mocked(executeQuery).mockImplementation(async ({ query }) => {
    if (query.includes('_socket_metadata.projects')) {
      return projects instanceof Error
        ? { data: undefined, error: projects as any }
        : { data: projects as any, error: undefined }
    }
    return { data: (query.includes('AS bytes') ? slots : []) as any, error: undefined }
  })
  await syncPipelines()
  vi.clearAllMocks()
})

describe('the disk limit', () => {
  it('counts the limit of the pipeline, and the free disk of the server', () => {
    expect(isOverLimit(257 * MB, 256, null)).toBe(true)
    expect(isOverLimit(200 * MB, 256, 50_000 * MB)).toBe(false)
    expect(isOverLimit(200 * MB, 256, 500 * MB)).toBe(true)
    // Letting go of next to nothing would not help a full disk
    expect(isOverLimit(10 * MB, 256, 500 * MB)).toBe(false)
  })

  it('lets go of the changes of a pipeline over it, and says so', async () => {
    given([row(1), row(2)])
    slots = [
      { slot_name: slotName(id(1)), bytes: String(300 * MB) },
      { slot_name: slotName(id(2)), bytes: String(3 * MB) },
    ]
    await syncPipelines()
    expect(dropped()).toEqual([slotName(id(1))])
    expect(updateRow).toHaveBeenCalledWith(id(1), {
      phase: 'ended',
      message: expect.stringContaining('256 MB'),
    })
    expect(runnerOf(id(2))).toBeDefined()
  })

  it('says that a restore was the cause, and not the limit', async () => {
    given([row(1)])
    slots = [{ slot_name: slotName(id(1)), bytes: String(300 * MB), elsewhere: true }]
    await syncPipelines()
    expect(dropped()).toEqual([slotName(id(1))])
    expect(vi.mocked(updateRow).mock.calls[0][1].message).toContain('restored from a backup')
  })

  it('counts for a paused pipeline too', async () => {
    given([row(1, { enabled: false })])
    slots = [{ slot_name: slotName(id(1)), bytes: String(300 * MB) }]
    await syncPipelines()
    expect(dropped()).toEqual([slotName(id(1))])
    expect(runnerOf(id(1))).toBeUndefined()
  })
})

describe('changes nobody will read', () => {
  it('are let go of when the pipeline is not in the list', async () => {
    slots = [{ slot_name: slotName(id(9)), bytes: '1' }]
    await syncPipelines()
    expect(dropped()).toEqual([slotName(id(9))])
  })

  it('are let go of when the project was deleted', async () => {
    given([row(1, { project_ref: 'old' })])
    slots = [{ slot_name: slotName(id(1)), bytes: '1' }]
    await syncPipelines()
    expect(dropped()).toEqual([slotName(id(1))])
  })

  it('are kept when it cannot be told whether the project is still there', async () => {
    given([row(1, { project_ref: 'old' })])
    slots = [{ slot_name: slotName(id(1)), bytes: '1' }]
    projects = new Error('database is starting up')
    await syncPipelines()
    expect(dropped()).toEqual([])
  })

  it('never reads the default project for a project whose own database is not known', async () => {
    given([row(1, { project_ref: 'own-stack' })])
    projects = [{ own: true, removed: false }]
    await syncPipelines()
    expect(runnerOf(id(1))).toBeUndefined()
  })
})

describe('starting and stopping', () => {
  it('runs each pipeline once, and stops it when it is paused', async () => {
    given([row(1)])
    await Promise.all([syncPipelines(), syncPipelines()])
    const runner = runnerOf(id(1))!
    await syncPipelines()
    expect(runnerOf(id(1))).toBe(runner)
    given([row(1, { enabled: false })])
    await syncPipelines()
    expect(runner.stop).toHaveBeenCalled()
    expect(runnerOf(id(1))).toBeUndefined()
  })

  it('does not start one that is being changed', async () => {
    given([row(1)])
    await withStoppedPipeline(id(1), async () => {
      await syncPipelines()
      expect(runnerOf(id(1))).toBeUndefined()
      await expect(withStoppedPipeline(id(1), async () => {})).rejects.toThrow('already')
    })
    await vi.waitFor(() => expect(runnerOf(id(1))).toBeDefined())
  })
})
