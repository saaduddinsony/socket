import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { connectPostgres } from './destinations/postgres'
import { parseConfig, splitConfig, testConfig, toPublic, updatePipeline } from './pipelines'
import { stuckState } from './problems'
import { openSecrets, sealSecrets } from './secrets'
import { ensureServerKeys } from '../server-keys'
import { getRow, updateRow, type PipelineRow } from './store'

vi.mock('./manager', () => ({
  runnerOf: () => undefined,
  stackOf: vi.fn(),
  waitingBytesOf: () => 5,
  syncPipelines: vi.fn(async () => {}),
  withStoppedPipeline: (_: string, change: () => unknown) => change(),
}))
vi.mock('../query', () => ({ executeQuery: vi.fn(async () => ({ data: [] })) }))
vi.mock('../metadata', () => ({ ensureMetadataSchema: vi.fn(), getSocketProjectByRef: vi.fn() }))
vi.mock('./store', async (original) => ({
  ...(await original<typeof import('./store')>()),
  getRow: vi.fn(),
  updateRow: vi.fn(),
}))
vi.mock('./destinations/postgres', () => ({
  connectPostgres: vi.fn(async () => ({
    query: async () => ({ rows: [{ allowed: true }] }),
    end: async () => {},
  })),
}))

// The key that seals, as Studio makes it when it starts
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipelines-'))
vi.stubEnv('SOCKET_BACKUP_DIR', dir)
vi.stubEnv('PG_META_CRYPTO_KEY', 'an-env-key-of-more-than-16-characters')
await ensureServerKeys()
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const place = { host: 'db.example.com', port: 5432, database: 'd', user: 'u', schema: 's' }
const ID = '11111111-1111-4111-8111-111111111111'
const row = {
  id: ID,
  project_ref: 'default',
  name: 'Reports',
  kind: 'postgres',
  config: { ...place, ssl: 'require' },
  secrets: sealSecrets(
    { password: 'hunter2' },
    { project_ref: 'default', kind: 'postgres', config: { ...place, ssl: 'require' } }
  ),
  tables: [{ schema: 'public', name: 'orders' }],
  copy_existing: true,
  max_wal_mb: 1024,
  enabled: true,
  phase: 'active',
  message: null,
  copied: { '["public","orders"]': { rows: 3, done: true } },
  changes_sent: 0,
} as unknown as PipelineRow

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getRow).mockResolvedValue(row)
})

describe('secrets', () => {
  it('open for the same project and destination only', () => {
    const route = { project_ref: 'shop', kind: 'http', config: { url: 'https://a.example' } }
    const secrets = sealSecrets({ password: 'x' }, route)
    expect(secrets).not.toContain('x"')
    expect(openSecrets({ ...route, secrets })).toEqual({ password: 'x' })
    expect(openSecrets({ ...route, secrets, project_ref: 'other' })).toBeNull()
    expect(openSecrets({ ...route, secrets, config: { url: 'https://b.example' } })).toBeNull()
    expect(openSecrets({ ...route, secrets: 'nonsense' })).toBeNull()
  })

  it('never leave the server', () => {
    const shown = toPublic(row)
    expect(JSON.stringify(shown)).not.toContain('hunter2')
    expect(shown.secrets).toEqual(['password'])
    expect(shown.tables).toEqual([
      { schema: 'public', name: 'orders', copied: true, copied_rows: 3 },
    ])
  })

  it('are kept apart from what may be shown', () => {
    const config = parseConfig('http', {
      url: 'https://example.com',
      headers: 'Authorization: Bearer x',
    })
    expect(splitConfig(config)).toEqual({
      open: { url: 'https://example.com/' },
      secrets: { headers: 'Authorization: Bearer x' },
    })
  })
})

describe('changing a destination', () => {
  it('uses the saved password while the place is the same', async () => {
    await testConfig('default', { id: ID, config: { ...place, ssl: 'require' } })
    expect(vi.mocked(connectPostgres).mock.calls[0][0].password).toBe('hunter2')
  })

  it.each([
    { host: 'evil.example.com' },
    { port: 6000 },
    { user: 'other' },
    // Would send the password in the open
    { ssl: 'disable' },
  ])('never sends the saved password to %o', async (change) => {
    await testConfig('default', { id: ID, config: { ...place, ssl: 'require', ...change } })
    expect(vi.mocked(connectPostgres).mock.calls[0][0].password).toBeUndefined()
  })

  it('refuses another place for a pipeline that sent rows already', async () => {
    const config = { ...place, ssl: 'require', database: 'other' }
    await expect(updatePipeline('default', ID, { config })).rejects.toThrow('make a new pipeline')
    expect(updateRow).not.toHaveBeenCalled()
  })

  it('pauses without touching the rest', async () => {
    await updatePipeline('default', ID, { enabled: false })
    expect(connectPostgres).not.toHaveBeenCalled()
    expect(updateRow).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ enabled: false, name: 'Reports', copied: row.copied })
    )
  })

  it('finds a pipeline only in its own project', async () => {
    vi.mocked(getRow).mockResolvedValue(null)
    await expect(updatePipeline('other', ID, {})).rejects.toMatchObject({ status: 404 })
    expect(getRow).toHaveBeenCalledWith(ID, 'other')
    await expect(updatePipeline('other', "x' or 1=1", {})).rejects.toMatchObject({ status: 404 })
    expect(getRow).toHaveBeenCalledTimes(1)
  })
})

describe('what the Issues list hears', () => {
  const running = { failingSince: null }

  it('is only what does not get through', () => {
    expect(stuckState(row, running)).toBeNull()
    expect(stuckState(row, { failingSince: 5 })).toEqual({ state: 'failing', since: 5 })
    expect(stuckState({ ...row, enabled: false }, undefined)).toBeNull()
    expect(stuckState({ ...row, phase: 'ended', enabled: false }, undefined)).toMatchObject({
      state: 'ended',
    })
  })

  it('does not take a restart of Studio for a new problem, and does not lose an old one', () => {
    expect(stuckState(row, undefined)).toBeNull()
    expect(stuckState({ ...row, message: 'The connection broke off' }, running, 9)).toEqual({
      state: 'failing',
      since: 9,
    })
  })

  it('hears of a password that cannot be read any more', () => {
    expect(stuckState({ ...row, secrets: 'kept with another key' }, undefined)).toMatchObject({
      state: 'locked',
    })
  })
})

describe('checking what was typed', () => {
  it.each([
    ['postgres', { ...place, host: 'https://db.example.com' }, 'without https://'],
    ['postgres', { ...place, database: '' }, 'database'],
    ['clickhouse', { url: 'https://c.example.com', database: 'd', user: 'a:b' }, 'colon'],
    ['http', { url: 'file:///etc/passwd' }, 'https://'],
    ['http', { url: 'https://a.example', headers: 'Host: b' }, 'set by Socket'],
  ] as const)('%s %o', (kind, config, message) => {
    expect(() => parseConfig(kind, config)).toThrow(message)
  })
})
