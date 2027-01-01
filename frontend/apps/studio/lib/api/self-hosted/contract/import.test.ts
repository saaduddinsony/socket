import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createFunction, updateFunction } from '../functions/store'
import { runSqlScript } from '../pg-tools'
import { getAuthConfig, updateAuthConfig } from '../auth-config'
import { verifyAccessToken } from '../access-tokens'
import { importProject, settingsGrant } from './admin'

vi.mock('../functions/store', () => ({
  createFunction: vi.fn(),
  updateFunction: vi.fn(async () => null),
  getFunction: vi.fn(),
  listFunctions: vi.fn(async () => []),
  listSecrets: vi.fn(async () => []),
}))
vi.mock('../pg-tools', () => ({
  runSqlScript: vi.fn(),
  startPgTool: vi.fn(),
  toSchemaPattern: vi.fn(),
}))
vi.mock('../auth-config', async (original) => ({
  ...(await original<object>()),
  getAuthConfig: vi.fn(() => ({ JWT_EXP: 3600 })),
  isAuthConfigWritable: vi.fn(() => true),
  updateAuthConfig: vi.fn(),
}))
vi.mock('../access-tokens', async (original) => ({
  ...(await original<object>()),
  verifyAccessToken: vi.fn(async () => null),
}))
vi.mock('../query', () => ({
  executeQuery: vi.fn(async () => ({ data: [], error: undefined })),
}))

const bundle = {
  format: 1,
  files: {
    'socket.toml': 'format = 1\n\n[source]\nengine = "postgres"\n',
    'functions/functions.json': JSON.stringify([
      { slug: 'one' },
      { slug: 'two' },
      { slug: 'three' },
    ]),
    'functions/one/index.ts': '1',
    'functions/two/index.ts': '2',
    'functions/three/index.ts': '3',
  },
}

describe('an import whose functions cannot all be written', () => {
  beforeEach(() => vi.clearAllMocks())

  it('writes the others, and says which one is missing', async () => {
    vi.mocked(createFunction).mockImplementation(async (_ref, one) => {
      if (one.slug === 'two') throw new Error('no space left')
      return {} as never
    })
    const answer = await importProject(bundle, 'create', false)
    expect(runSqlScript).toHaveBeenCalledTimes(1)
    expect(answer.imported).toBe(true)
    expect(answer.functions).toMatchObject({
      written: ['one', 'three'],
      failed: [{ slug: 'two', why: 'no space left' }],
    })
    expect(answer.summary.functions).toBe(2)
  })

  it('writes none when the database refuses the rest', async () => {
    vi.mocked(runSqlScript).mockRejectedValueOnce(new Error('syntax error'))
    await expect(importProject(bundle, 'create', false)).rejects.toThrow('syntax error')
    expect(createFunction).not.toHaveBeenCalled()
    expect(updateFunction).not.toHaveBeenCalled()
  })

  it('writes none in a dry run', async () => {
    const answer = await importProject(bundle, 'create', true)
    expect(answer.functions.written).toEqual(['one', 'two', 'three'])
    expect(createFunction).not.toHaveBeenCalled()
  })
})

describe('sign-in settings in an import', () => {
  const withSettings = {
    format: 1,
    files: {
      'socket.toml': bundle.files['socket.toml'],
      'auth/config.json': JSON.stringify({ JWT_EXP: 900 }),
    },
  }
  const grant = (permissions: string[], projectRefs: string[] | null = null) =>
    vi.mocked(verifyAccessToken).mockResolvedValueOnce({
      id: 1,
      name: 'setup',
      projectRefs,
      permissions,
    } as never)
  beforeEach(() => vi.clearAllMocks())

  it('are named and stay as they are, with the key of the project alone', async () => {
    for (const dryRun of [true, false]) {
      const { auth } = await importProject(
        withSettings,
        'replace',
        dryRun,
        await settingsGrant(undefined)
      )
      expect(auth).toMatchObject({ changed: [], waiting: ['JWT_EXP'] })
    }
    expect(updateAuthConfig).not.toHaveBeenCalled()
  })

  it('change with an access token that may write settings of this project', async () => {
    grant(['settings_write'])
    const { auth } = await importProject(
      withSettings,
      'replace',
      false,
      await settingsGrant('sbp_x')
    )
    expect(getAuthConfig).toHaveBeenCalled()
    expect(updateAuthConfig).toHaveBeenCalledWith({ JWT_EXP: 900 })
    expect(auth).toMatchObject({ changed: ['JWT_EXP'], waiting: [] })
  })

  it('stop the import when the token does not fit', async () => {
    await expect(settingsGrant('sbp_x')).rejects.toMatchObject({ status: 401 })
    grant(['projects_read', 'database_write', 'api_keys_read'])
    await expect(settingsGrant('sbp_x')).rejects.toMatchObject({ status: 403 })
    grant(['settings_write'], ['another'])
    await expect(settingsGrant('sbp_x')).rejects.toMatchObject({ status: 403 })
  })
})
