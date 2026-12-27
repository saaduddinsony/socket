import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Change } from './changes'
import type { Destination } from './destinations/types'
import { PipelineRunner } from './runner'
import type { PipelineRow } from './store'
import { tableKey } from '@/lib/pipelines/pipelines'

const source = vi.hoisted(() => ({
  readTables: vi.fn(),
  copyTable: vi.fn(),
  readChanges: vi.fn(),
}))

vi.mock('./source', () => ({
  ...source,
  connectSource: async () => ({ query: async () => ({ rows: [] }), end: async () => {} }),
  flushedLsn: async () => BigInt(100),
  slotName: (id: string) => `slot_${id}`,
  ChangeReader: class {},
  StreamLostError: class extends Error {},
  advanceSlot: async () => {},
  checkSlot: async () => {},
  createSlot: async () => BigInt(1),
  describeRelation: async () => {},
  dropSlot: async () => {},
  ensurePublication: async () => {},
}))

const table = { oid: 1, schema: 'public', name: 'orders', key: ['id'], columns: [] }
const batch = (size: number) =>
  Array.from({ length: size }, () => ({ table })) as unknown as Change[]

/** Hands the batches over one after the other, as the real ones do */
const handOver = (sizes: number[]) => async (onBatch: (changes: Change[]) => Promise<void>) => {
  for (const size of sizes) await onBatch(batch(size))
}

let runner: PipelineRunner
/** Batches of this size are refused by the destination */
let refused: number | null

function start(row: Partial<PipelineRow>) {
  const destination = {
    prepare: async () => {},
    reset: async () => {},
    close: async () => {},
    write: async (changes: Change[]) => {
      if (changes.length === refused) throw new Error('A value does not fit')
    },
  } as unknown as Destination
  runner = new PipelineRunner({
    row: {
      id: 'p1',
      phase: 'active',
      start_lsn: '0/1',
      copy_existing: true,
      copied: {},
      changes_sent: 0,
      message: null,
      ...row,
    } as PipelineRow,
    config: {} as never,
    stack: {} as never,
    store: { save: async () => {} },
    openDestination: async () => destination,
  })
  runner.start()
}

const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000)

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: 0 })
  source.readTables.mockResolvedValue([table])
  source.copyTable.mockImplementation((_client, _table, _start, onBatch) =>
    handOver([20, 7, 30])(onBatch)
  )
  source.readChanges.mockImplementation(async (_client, _id, upTo, _reader, onBatch) => {
    await handOver([20, 7, 30])(onBatch)
    return upTo
  })
})

afterEach(async () => {
  const stopped = runner.stop()
  await minutes(1)
  await stopped
  vi.useRealTimers()
})

describe('since when a pipeline does not get further', () => {
  it('is nothing while all is well', async () => {
    refused = null
    start({})
    await minutes(10)
    expect(runner.state).toBe('running')
    expect(runner.failingSince).toBeNull()
  })

  it('counts from the first failure, although the batches before it go through each time', async () => {
    refused = 7
    start({ copied: { [tableKey(table)]: { rows: 0, done: true } } })
    await minutes(10)
    expect(source.readChanges.mock.calls.length).toBeGreaterThan(3)
    expect(runner.failingSince).toBe(0)

    refused = null
    await minutes(2)
    expect(runner.failingSince).toBeNull()
    expect(runner.message).toBeNull()
  })

  it('does so in the first copy too', async () => {
    refused = 7
    start({})
    await minutes(10)
    expect(runner.failingSince).toBe(0)
  })

  it('starts anew when a later place is the trouble', async () => {
    refused = 7
    start({})
    await minutes(3)
    refused = 30
    await minutes(3)
    expect(runner.failingSince).toBeGreaterThan(0)
  })
})
