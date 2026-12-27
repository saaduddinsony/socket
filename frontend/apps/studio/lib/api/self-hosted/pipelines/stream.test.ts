import { describe, expect, it, vi } from 'vitest'

import { toMirrors, type Change, type SourceTable } from './changes'
import { formatLsn, parseLsn, parsePgOutput } from './pgoutput'
import { ChangeReader, completeRows, listSourceTables } from './source'

/** Writes messages the way Postgres does */
const message = (kind: string, ...parts: Buffer[]) => Buffer.concat([Buffer.from(kind), ...parts])
const int = (value: number, size: 1 | 2 | 4) => {
  const buffer = Buffer.alloc(size)
  if (size === 1) buffer.writeUInt8(value)
  else if (size === 2) buffer.writeInt16BE(value)
  else buffer.writeInt32BE(value | 0)
  return buffer
}
const big = (value: bigint) => {
  const buffer = Buffer.alloc(8)
  buffer.writeBigInt64BE(value)
  return buffer
}
const text = (value: string) => Buffer.from(`${value}\0`)
const tuple = (...values: (string | null | undefined)[]) =>
  Buffer.concat([
    int(values.length, 2),
    ...values.map((value) => {
      if (value === null) return Buffer.from('n')
      if (value === undefined) return Buffer.from('u')
      return Buffer.concat([Buffer.from('t'), int(Buffer.byteLength(value), 4), Buffer.from(value)])
    }),
  ])
const relation = (columns: [name: string, isKey: boolean][], identity = 'd', oid = 7) =>
  message(
    'R',
    int(oid, 4),
    text('public'),
    text('notes'),
    Buffer.from(identity),
    int(columns.length, 2),
    ...columns.flatMap(([name, isKey]) => [
      int(isKey ? 1 : 0, 1),
      text(name),
      int(25, 4),
      int(-1, 4),
    ])
  )
const N = Buffer.from('N')
const K = Buffer.from('K')
const O = Buffer.from('O')

const table: SourceTable = {
  oid: 7,
  schema: 'public',
  name: 'notes',
  key: ['id'],
  columns: [
    { name: 'id', type: 'integer' },
    { name: 'body', type: 'text' },
    { name: 'code', type: 'character(5)' },
  ],
}
const reader = () => new ChangeReader(async () => table)
const read = async (from: ChangeReader, messages: Buffer[]) => {
  const changes: Change[] = []
  for (const [i, data] of messages.entries())
    changes.push(...(await from.read(BigInt(i + 1), data)))
  return changes
}

describe('positions in the change stream', () => {
  it('reads and writes them the way Postgres does', () => {
    expect(parseLsn('16/B374D848')).toBe(BigInt('0x16B374D848'))
    expect(formatLsn(parseLsn('16/B374D848'))).toBe('16/B374D848')
    expect(formatLsn(parseLsn('0/0'))).toBe('0/0')
    expect(() => parseLsn("0/0'; drop")).toThrow()
  })
})

describe('reading messages', () => {
  it('reads the begin and end of a transaction', () => {
    const at = BigInt(Date.UTC(2026, 11, 27) - Date.UTC(2000, 0, 1)) * BigInt(1000)
    expect(parsePgOutput(message('B', big(BigInt(5)), big(at), int(9, 4)))).toEqual({
      type: 'begin',
      finalLsn: BigInt(5),
      committedAt: new Date('2026-12-27T00:00:00Z'),
      xid: 9,
    })
    expect(
      parsePgOutput(message('C', int(0, 1), big(BigInt(5)), big(BigInt(6)), big(at)))
    ).toMatchObject({ type: 'commit', endLsn: BigInt(6) })
  })

  it('tells null, empty and "not sent" apart, and counts bytes, not letters', () => {
    const parsed = parsePgOutput(message('I', int(7, 4), N, tuple('é', null, undefined, '')))
    expect(parsed).toEqual({ type: 'insert', oid: 7, row: ['é', null, undefined, ''] })
  })

  it('skips messages it does not need', () => {
    expect(parsePgOutput(message('Y', int(1, 4)))).toEqual({ type: 'other' })
  })
})

describe('turning messages into changes', () => {
  const start = relation([
    ['id', true],
    ['body', false],
    ['code', false],
  ])

  it('gives an update the key the row had before', async () => {
    const [change] = await read(reader(), [
      start,
      message('U', int(7, 4), K, tuple('1', null, null), N, tuple('2', 'x', 'ab   ')),
    ])
    expect(change).toMatchObject({ op: 'update', key: { id: '1' } })
    expect(change.row).toEqual({ id: '2', body: 'x', code: 'ab' })
  })

  it('leaves out a value that was not sent, unless the old row has it', async () => {
    const update = (before: Buffer[]) => [
      start,
      message('U', int(7, 4), ...before, N, tuple('1', undefined, null)),
    ]
    const [without] = await read(reader(), update([]))
    expect(without.row).toEqual({ id: '1', code: null })
    const [full] = await read(reader(), update([O, tuple('1', 'long text', 'x')]))
    expect(full.row).toEqual({ id: '1', body: 'long text', code: null })
  })

  it('gives changes at one position a number each', async () => {
    const from = reader()
    await from.read(BigInt(1), start)
    const insert = (id: string) => message('I', int(7, 4), N, tuple(id, null, null))
    const [a] = await from.read(BigInt(9), insert('1'))
    const [b] = await from.read(BigInt(9), insert('2'))
    const [c] = await from.read(BigInt(10), insert('3'))
    expect([a.sequence, b.sequence, c.sequence]).toEqual([0, 1, 0])
  })

  it('passes by tables it was not told about', async () => {
    expect(await read(reader(), [message('I', int(8, 4), N, tuple('1'))])).toEqual([])
  })
})

const change = (op: Change['op'], id: string, more: Partial<Change> = {}): Change => ({
  op,
  table,
  lsn: BigInt(1),
  sequence: 0,
  committedAt: null,
  key: { id },
  ...(op === 'delete' ? {} : { row: { id, body: op, code: null } }),
  ...more,
})

describe('boiling a batch down', () => {
  it('keeps the last state of each row', () => {
    const [mirror] = toMirrors([
      change('insert', '1'),
      change('update', '1'),
      change('insert', '2'),
      change('delete', '2'),
      change('delete', '3'),
      change('insert', '3'),
    ])
    expect(mirror.upserts.map(({ row }) => [row.id, row.body])).toEqual([
      ['1', 'update'],
      ['3', 'insert'],
    ])
    expect(mirror.deletes.map(({ key }) => key)).toEqual([{ id: '2' }])
  })

  it('removes the old key when a key changes, also when two rows swap', () => {
    const moved = (from: string, to: string) =>
      change('update', from, { row: { id: to, body: `was ${from}`, code: null } })
    const [mirror] = toMirrors([moved('1', '9'), moved('2', '1'), moved('9', '2')])
    expect(mirror.upserts.map(({ row }) => [row.id, row.body])).toEqual([
      ['1', 'was 2'],
      ['2', 'was 9'],
    ])
    expect(mirror.deletes.map(({ key }) => key.id)).toEqual(['9'])
  })

  it('forgets what was before a truncate', () => {
    const [mirror] = toMirrors([
      change('insert', '1'),
      { ...change('truncate', ''), row: undefined, key: undefined },
      change('insert', '2'),
    ])
    expect(mirror.truncate).toBe(true)
    expect(mirror.upserts.map(({ row }) => row.id)).toEqual(['2'])
  })
})

describe('looking up large values', () => {
  it('fills in what the stream left out, and leaves a row that is gone as it is', async () => {
    const query = vi.fn(async (request: string | { text: string }) =>
      typeof request === 'string'
        ? {
            rows: [
              {
                oid: '7',
                schema: 'public',
                name: 'notes',
                key: ['id'],
                columns: table.columns.map((column) => ({ ...column, type_oid: '25' })),
              },
            ],
          }
        : { rows: [['1', 'long text', 'x']] }
    )
    const there = change('update', '1', { row: { id: '1', code: null } })
    const gone = change('update', '2', { row: { id: '2', code: null } })
    await completeRows({ query } as any, [there, gone, change('insert', '3')])
    expect(there.row).toEqual({ id: '1', code: null, body: 'long text' })
    expect(gone.row).toEqual({ id: '2', code: null })
    expect(query).toHaveBeenCalledTimes(2)
  })
})

describe('tables that can be in a pipeline', () => {
  it('says why one cannot', async () => {
    const row = (more: object) => ({ schema: 'public', name: 't', rows_estimate: '5', ...more })
    const query = async () => ({
      rows: [
        row({ key: ['id'], identity: 'd' }),
        row({ key: ['id'], identity: 'f' }),
        row({ key: null, identity: 'd' }),
        row({ key: ['id'], identity: 'n' }),
        row({ key: ['id'], identity: 'i' }),
      ],
    })
    const tables = await listSourceTables({ query } as any)
    expect(tables.map(({ problem }) => problem === null)).toEqual([true, true, false, false, false])
    expect(tables[2].problem).toContain('no primary key')
  })
})
