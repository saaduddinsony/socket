import crypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import type { Change, SourceTable } from '../changes'
import { parseHeaderLines, parseWebAddress, patiently } from '../web'
import { ClickHouseDestination, clickhouseType } from './clickhouse'
import { HttpDestination, httpChange, signature } from './http'
import { PostgresDestination } from './postgres'

const table: SourceTable = {
  oid: 1,
  schema: 'shop',
  name: 'orders',
  key: ['id'],
  columns: [
    { name: 'id', type: 'bigint' },
    { name: 'pa"id', type: 'boolean' },
    { name: 'made', type: 'timestamp with time zone' },
  ],
}
const change = (more: Partial<Change> = {}): Change => ({
  op: 'insert',
  table,
  lsn: BigInt(255),
  sequence: 2,
  committedAt: new Date('2026-12-27T09:30:00Z'),
  key: { id: '9007199254740993' },
  row: { id: '9007199254740993', 'pa"id': 't', made: '2026-12-27 09:30:00.5+00' },
  ...more,
})

describe('Postgres', () => {
  const run = (rules: [RegExp, unknown[]][]) =>
    vi.fn(async (text: string, _values?: unknown[]) => ({
      rows: (rules.find(([pattern]) => pattern.test(text))?.[1] ?? []) as any[],
    }))
  const texts = (query: ReturnType<typeof run>) => query.mock.calls.map(([text]) => text)

  it('makes and marks a table, then writes rows in one transaction', async () => {
    const query = run([])
    await new PostgresDestination(query, 'p1', 'copy').write([change()])
    const all = texts(query)
    const create = all.find((text) => text.includes('CREATE TABLE'))!
    expect(create).toContain('CREATE TABLE "copy"."shop_orders" ("id" bigint, "pa""id" boolean')
    expect(create).toContain('PRIMARY KEY ("id")')
    expect(create).toContain("IS 'socket pipeline p1'")
    expect(all.slice(-3).map((text) => text.trim().split(/\s/)[0])).toEqual([
      'BEGIN',
      'INSERT',
      'COMMIT',
    ])
    expect(query.mock.calls.at(-2)![1]).toEqual([
      ['9007199254740993'],
      ['t'],
      ['2026-12-27 09:30:00.5+00'],
    ])
  })

  it.each([null, 'socket pipeline another'])(
    'never writes to a table it did not make (%s)',
    async (mark) => {
      const query = run([[/obj_description/, [{ mark }]]])
      const destination = new PostgresDestination(query, 'p1', 'copy')
      await expect(destination.write([change()])).rejects.toThrow('did not make')
      await expect(destination.reset(table)).rejects.toThrow('did not make')
      expect(texts(query).every((text) => /obj_description/.test(text))).toBe(true)
    }
  )

  it('adds a new column and drops none', async () => {
    const query = run([
      [/obj_description/, [{ mark: 'socket pipeline p1' }]],
      [
        /format_type/,
        [
          { name: 'id', type: 'integer' },
          { name: 'pa"id', type: 'boolean' },
          { name: 'old', type: 'text' },
        ],
      ],
    ])
    await new PostgresDestination(query, 'p1', 'copy').prepare(table)
    const alter = texts(query).find((text) => text.startsWith('ALTER TABLE'))!
    expect(alter).toContain('ALTER COLUMN "id" TYPE bigint')
    expect(alter).toContain('ADD COLUMN "made" timestamp with time zone')
    expect(alter).not.toContain('DROP')
  })

  it('undoes a batch that failed halfway', async () => {
    const query = run([])
    query.mockImplementation(async (text) => {
      if (text.startsWith('INSERT')) throw new Error('disk full')
      return { rows: [] }
    })
    const destination = new PostgresDestination(query, 'p1', 'copy')
    await expect(destination.write([change()])).rejects.toThrow('disk full')
    expect(texts(query).at(-1)).toBe('ROLLBACK')
  })
})

describe('ClickHouse', () => {
  it.each([
    ['integer', 'Int32'],
    ['numeric(12,3)', 'Decimal(12, 3)'],
    ['numeric', 'String'],
    ['numeric(3,-2)', 'String'],
    ['timestamp(3) with time zone', "DateTime64(6, 'UTC')"],
    ['jsonb', 'String'],
    ['integer[]', 'String'],
  ])('keeps %s as %s', (postgres, clickhouse) => {
    expect(clickhouseType(postgres)).toBe(clickhouse)
  })

  it('writes a version with each row, deleted rows too', async () => {
    const run = vi.fn(async (_sql: string, _body?: string) => '')
    await new ClickHouseDestination(run, 'p1', 'copy').write([
      change(),
      change({ op: 'delete', key: { id: '5' }, row: undefined, lsn: BigInt(300) }),
    ])
    const [sql, body] = run.mock.calls.at(-1)!
    expect(sql).toContain('INSERT INTO `copy`.`shop_orders`')
    expect(body!.split('\n').map((line) => JSON.parse(line))).toEqual([
      { id: '5', _socket_version: '300', _socket_deleted: 1 },
      {
        id: '9007199254740993',
        'pa"id': true,
        made: '2026-12-27 09:30:00.5+00:00',
        _socket_version: '255',
        _socket_deleted: 0,
      },
    ])
    const create = run.mock.calls.map(([text]) => text).find((text) => /^CREATE TABLE/.test(text))!
    expect(create).toContain('`id` Int64,')
    expect(create).toContain('`pa"id` Nullable(Bool)')
  })

  it('never writes to a table it did not make', async () => {
    const run = vi.fn(async () => '{"comment":""}\n')
    const destination = new ClickHouseDestination(run, 'p1', 'copy')
    await expect(destination.reset(table)).rejects.toThrow('did not make')
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('HTTP address', () => {
  it('sends numbers that would be rounded as text, and the same id every time', () => {
    expect(httpChange(change())).toEqual({
      id: '0/FF:2',
      op: 'insert',
      schema: 'shop',
      table: 'orders',
      committed_at: '2026-12-27T09:30:00.000Z',
      key: { id: '9007199254740993' },
      row: { id: '9007199254740993', 'pa"id': true, made: '2026-12-27 09:30:00.5+00' },
    })
    expect(httpChange(change({ row: { id: '1', made: null } }))).toMatchObject({
      not_sent: ['pa"id'],
    })
  })

  it('signs what it sends', () => {
    const [t, v1] = signature('secret', '{}', 1_700_000_000_000).split(',')
    expect(t).toBe('t=1700000000')
    expect(v1.slice(3)).toBe(
      crypto.createHmac('sha256', 'secret').update('1700000000.{}').digest('hex')
    )
  })

  it('splits a batch, keeps the order and stops at the first refusal', async () => {
    const about = { id: 'p1', name: 'N', project: 'default' }
    const bodies: any[] = []
    const send = vi.fn(async (body: string) => {
      bodies.push(JSON.parse(body))
      return { status: bodies.length === 2 ? 500 : 200, body: '' }
    })
    const changes = Array.from({ length: 1200 }, (_, i) => change({ sequence: i }))
    await expect(new HttpDestination(send, about).write(changes)).rejects.toThrow('answered 500')
    expect(bodies.map((body) => body.changes.length)).toEqual([500, 500])
    expect(bodies[1].changes[0].id).toBe('0/FF:500')
  })
})

describe('web requests', () => {
  it('takes only addresses it can use', () => {
    expect(parseWebAddress('https://example.com/a?b=c').href).toBe('https://example.com/a?b=c')
    expect(() => parseWebAddress('ftp://example.com')).toThrow('https://')
    expect(() => parseWebAddress('https://me:secret@example.com')).toThrow('password')
  })

  it('reads headers, and keeps the ones that matter for itself', () => {
    expect(parseHeaderLines('Authorization: Bearer a:b\n\n X-A : 1 ')).toEqual({
      Authorization: 'Bearer a:b',
      'X-A': '1',
    })
    expect(() => parseHeaderLines('Host: other')).toThrow('set by Socket')
    expect(() => parseHeaderLines('no colon')).toThrow('one per line')
  })

  it('tries again after a passing failure, and gives up after the last wait', async () => {
    const isPassing = (status: number) => status >= 500
    const answers = [500, 503, 200]
    const send = vi.fn(async () => ({ status: answers.shift() ?? 500, body: '' }))
    expect((await patiently(send, isPassing, undefined, [0, 0, 0])).status).toBe(200)
    expect(send).toHaveBeenCalledTimes(3)
    const refused = vi.fn(async () => ({ status: 400, body: '' }))
    expect((await patiently(refused, isPassing, undefined, [0, 0])).status).toBe(400)
    expect(refused).toHaveBeenCalledTimes(1)
    const down = vi.fn(async () => Promise.reject(new Error('ECONNRESET')))
    await expect(patiently(down, isPassing, undefined, [0, 0])).rejects.toThrow('ECONNRESET')
    expect(down).toHaveBeenCalledTimes(3)
  })
})
