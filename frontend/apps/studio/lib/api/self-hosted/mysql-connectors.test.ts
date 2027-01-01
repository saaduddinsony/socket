import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  connectionUrl,
  createMySQLConnector,
  foreignSchemaGrants,
  mysqlSupport,
  parseAddress,
  syncSql,
  testMySQLConnector,
} from './mysql-connectors'

const mocks = vi.hoisted(() => ({ project: vi.fn(), records: vi.fn(), connect: vi.fn() }))
vi.mock('./project-role', () => ({ executeProjectSql: mocks.project }))
vi.mock('./query', () => ({ executeQuery: mocks.records }))
vi.mock('./metadata', () => ({
  ensureMetadataSchema: vi.fn(),
  getProjectStack: vi.fn(),
  isProjectStackPaused: () => false,
  mysqlPurpose: (id: number) => `mysql:${id}`,
}))
vi.mock('./mysql-migration', async (original) => ({
  ...(await original<typeof import('./mysql-migration')>()),
  connectMySql: mocks.connect,
}))

const address = {
  host: 'mysql.example.com',
  port: 3306,
  database_name: 'shop',
  username: 'reader',
  password: 'p@ss:w/rd',
}
/** Answers each statement by the first pattern it matches */
const answers = (list: [RegExp, unknown[] | Error][]) =>
  mocks.project.mockImplementation(async ({ query }: { query: string }) => {
    const found = list.find(([pattern]) => pattern.test(query))?.[1] ?? []
    return found instanceof Error ? { error: found } : { data: found }
  })
const pg = (version: number, wrappers: string | null): [RegExp, unknown[]] => [
  /server_version_num/,
  [{ version, wrappers }],
]
const sentTo = (mock: typeof mocks.project) => mock.mock.calls.map(([{ query }]) => query).join('\n')

beforeEach(() => {
  mocks.project.mockReset()
  mocks.records.mockReset().mockResolvedValue({ data: [] })
  mocks.connect.mockReset().mockResolvedValue({ end: async () => {} })
})

describe('where live MySQL tables work', () => {
  it.each([
    [170006, '0.6.1', { available: true, reason: null, postgres: 17 }],
    [170006, '0.10.0', { available: true, reason: null, postgres: 17 }],
    [150008, '0.4.6', { available: false, reason: 'postgres', postgres: 15 }],
    [170006, null, { available: false, reason: 'extension', postgres: 17 }],
  ])('on version %i with wrappers %s', async (version, wrappers, expected) => {
    answers([pg(version, wrappers)])
    expect(await mysqlSupport()).toEqual(expected)
  })

  it('says how to get there instead of failing later', async () => {
    answers([pg(150008, '0.4.6')])
    await expect(testMySQLConnector(address)).rejects.toThrow(/Database > Postgres version/)
    expect(mocks.connect).not.toHaveBeenCalled()
  })
})

describe('the address', () => {
  it('keeps every character of the password', () => {
    expect(connectionUrl(address)).toBe('mysql://reader:p%40ss%3Aw%2Frd@mysql.example.com:3306/shop')
    expect(connectionUrl({ ...address, host: '2001:db8::1' })).toContain('@[2001:db8::1]:3306/')
  })

  it.each([
    [{ host: 'mysql.example.com/other' }, /The host is/],
    [{ host: 'a@b' }, /The host is/],
    [{ host: '' }, /host is missing/],
    [{ port: 70000 }, /port is a number/],
    [{ password: '' }, /password is missing/],
  ])('refuses %o', (change, message) => {
    expect(() => parseAddress({ ...address, ...change })).toThrow(message)
  })
})

describe('the statements', () => {
  it('give visitors and app users nothing', () => {
    const sql = foreignSchemaGrants('shop')
    expect(sql).toMatch(/REVOKE ALL ON ALL TABLES IN SCHEMA "?shop"? FROM anon, authenticated/)
    expect(sql).not.toMatch(/GRANT .* TO .*(anon|authenticated)/)
  })

  it('never take away a table that something else needs', () => {
    const sql = syncSql('shop', 'socket_mysql_shop', "it's")
    expect(sql).toContain("'it''s'")
    expect(sql.match(/DROP FOREIGN TABLE[^;]*;/g)).toHaveLength(2)
    expect(sql).not.toMatch(/DROP FOREIGN TABLE[^;]*CASCADE/)
  })

  it('test a connection and leave nothing behind', async () => {
    answers([
      pg(170006, '0.6.1'),
      [/create_secret/, [{ id: '6f0c2f0e-6c1c-4a53-9a2b-1c36b7a4b3aa' }]],
      [/IMPORT FOREIGN SCHEMA/, new Error('socket_tables:3')],
    ])
    expect(await testMySQLConnector(address)).toMatchObject({ success: true, tableCount: 3 })
    expect(sentTo(mocks.project)).toMatch(/DELETE FROM vault.secrets/)
    expect(sentTo(mocks.project)).not.toContain('p%40ss')
  })

  it('say in words when Postgres cannot reach MySQL', async () => {
    answers([
      pg(170006, '0.6.1'),
      [/create_secret/, [{ id: '6f0c2f0e-6c1c-4a53-9a2b-1c36b7a4b3aa' }]],
      [/IMPORT FOREIGN SCHEMA/, new Error('mysql connection or query error')],
    ])
    await expect(testMySQLConnector(address)).rejects.toThrow(/cannot read from MySQL.*not encrypted/s)
  })
})

describe('a new connection', () => {
  it('does not touch a schema that is there already', async () => {
    answers([pg(170006, '0.6.1'), [/to_regnamespace/, [{ found: true }]]])
    await expect(
      createMySQLConnector('default', { ...address, name: 'Shop', foreign_schema: 'shop' })
    ).rejects.toThrow(/already has a schema/)
    expect(sentTo(mocks.project)).not.toMatch(/CREATE SERVER/)
  })

  it.each(['auth', '_socket_metadata', 'has space'])('refuses the schema %s', async (foreign_schema) => {
    await expect(
      createMySQLConnector('default', { ...address, name: 'Shop', foreign_schema })
    ).rejects.toThrow(/schema/)
    expect(mocks.project).not.toHaveBeenCalled()
  })
})
