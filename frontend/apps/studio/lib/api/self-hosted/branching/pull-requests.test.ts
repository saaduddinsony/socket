import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../metadata', () => ({
  getProjectStack: vi.fn(),
  getSocketProjectByRef: vi.fn(async () => ({ ref: 'default', branch_of: null })),
}))
vi.mock('../pg-tools', () => ({ runSqlScript: vi.fn() }))
vi.mock('../query', () => ({ executeQuery: vi.fn() }))
vi.mock('../project-stack', () => ({
  defaultStack: () => ({ jwtSecret: 'a-secret-of-this-server' }),
  runWithProjectStack: (_stack: unknown, fn: () => unknown) => fn(),
}))
vi.mock('./branches', () => {
  class BranchError extends Error {
    constructor(
      public status: number,
      message: string
    ) {
      super(message)
    }
  }
  return {
    BranchError,
    branchQuery: vi.fn(async () => []),
    createStackBranch: vi.fn(),
    deleteStackBranch: vi.fn(),
    getBranchRow: vi.fn(),
  }
})

import { branchQuery, createStackBranch, deleteStackBranch, getBranchRow } from './branches'
import {
  cleanMigrationsPath,
  decryptToken,
  encryptToken,
  migrationFiles,
  planSync,
  savePullRequestSettings,
  syncPullRequests,
} from './pull-requests'

const pr = (number: number, sha: string) => ({ number, head: { ref: `b${number}`, sha } })

describe('planSync', () => {
  it('makes a branch for a pull request that has none', () => {
    expect(planSync([pr(1, 'a')], [])).toEqual({ create: [1], apply: [], gone: [] })
  })

  it('looks at a ready branch again only when the pull request has a new commit', () => {
    const branches = [
      { pr_number: 1, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'a' } },
      { pr_number: 2, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'old' } },
      { pr_number: 3, status: 'CREATING_PROJECT', pr_state: null },
      { pr_number: 4, status: 'MIGRATIONS_FAILED', pr_state: null },
    ]
    const plan = planSync([pr(1, 'a'), pr(2, 'new'), pr(3, 'x'), pr(4, 'y')], branches)
    expect(plan).toEqual({ create: [], apply: [2], gone: [] })
  })

  it('names the branches whose pull request is not open any more', () => {
    const branches = [{ pr_number: 9, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'a' } }]
    expect(planSync([], branches).gone).toEqual([9])
  })
})

describe('migrationFiles', () => {
  const files = [
    { filename: 'supabase/migrations/2_b.sql', status: 'added' },
    { filename: 'supabase/migrations/1_a.sql', status: 'added' },
    { filename: 'supabase/migrations/0_old.sql', status: 'modified' },
    { filename: 'supabase/migrations/3_gone.sql', status: 'removed' },
    { filename: 'supabase/migrations/nested/4.sql', status: 'added' },
    { filename: 'supabase/migrations/notes.md', status: 'added' },
    { filename: 'supabase/migrations-old/5.sql', status: 'added' },
    { filename: 'src/app.sql', status: 'added' },
  ]

  it('takes only new SQL files directly in the folder, in name order', () => {
    expect(migrationFiles(files, 'supabase/migrations').toRun).toEqual([
      'supabase/migrations/1_a.sql',
      'supabase/migrations/2_b.sql',
    ])
  })

  it('never runs a file twice, and says which ones changed after they ran', () => {
    const again = migrationFiles(
      [
        { filename: 'supabase/migrations/1_a.sql', status: 'modified' },
        { filename: 'supabase/migrations/2_b.sql', status: 'added' },
        { filename: 'supabase/migrations/6_c.sql', status: 'added' },
      ],
      'supabase/migrations',
      ['supabase/migrations/1_a.sql', 'supabase/migrations/2_b.sql']
    )
    expect(again).toEqual({
      toRun: ['supabase/migrations/6_c.sql'],
      changed: ['supabase/migrations/1_a.sql'],
    })
  })

  it('does not run a file that existed before the pull request and was edited in it', () => {
    expect(migrationFiles([{ filename: 'm/0_old.sql', status: 'modified' }], 'm', [])).toEqual({
      toRun: [],
      changed: [],
    })
  })
})

describe('the saved token', () => {
  it('is not stored as it was typed, and reads back the same', () => {
    const stored = encryptToken('github_pat_example')
    expect(stored).not.toContain('github_pat_example')
    expect(decryptToken(stored)).toBe('github_pat_example')
    expect(encryptToken('github_pat_example')).not.toBe(stored)
  })

  it('is refused when it was tampered with', () => {
    const parts = encryptToken('abc').split(':')
    parts[3] = Buffer.from('zzz').toString('base64')
    expect(() => decryptToken(parts.join(':'))).toThrow()
  })
})

describe('cleanMigrationsPath', () => {
  it('falls back to the usual folder and trims slashes', () => {
    expect(cleanMigrationsPath('')).toBe('supabase/migrations')
    expect(cleanMigrationsPath('/db/migrations/')).toBe('db/migrations')
  })
  it('refuses a path that leaves the repository', () => {
    expect(() => cleanMigrationsPath('../secrets')).toThrow()
    expect(() => cleanMigrationsPath('a//b')).toThrow()
  })
})

describe('with GitHub', () => {
  const fetchMock = vi.fn()
  const answer = (status: number, body: unknown) =>
    ({ ok: status < 400, status, json: async () => body, text: async () => String(body) }) as any

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
    vi.mocked(branchQuery).mockReset()
    vi.mocked(branchQuery).mockResolvedValue([])
    vi.mocked(createStackBranch).mockReset()
    vi.mocked(deleteStackBranch).mockReset()
    vi.mocked(getBranchRow).mockReset()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not save a repository the token cannot see', async () => {
    fetchMock.mockResolvedValue(answer(404, {}))
    await expect(
      savePullRequestSettings('default', { repo: 'acme/shop', token: 't' })
    ).rejects.toThrow('GitHub does not show this repository to the token.')
    const writes = vi.mocked(branchQuery).mock.calls.filter(([sql]) => /INSERT/.test(sql))
    expect(writes).toEqual([])
  })

  it('refuses a repository that is not written as owner/name before asking GitHub', async () => {
    await expect(
      savePullRequestSettings('default', { repo: 'https://github.com/acme/shop', token: 't' })
    ).rejects.toThrow('owner/name')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('saves the token encrypted and sends it only to GitHub', async () => {
    fetchMock.mockResolvedValue(answer(200, { full_name: 'acme/shop' }))
    await savePullRequestSettings('default', { repo: 'acme/shop', token: 'tok-123' }).catch(
      () => undefined
    )
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/repos/acme/shop')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer tok-123')
    const insert = vi.mocked(branchQuery).mock.calls.find(([sql]) => /INSERT/.test(sql))!
    expect(JSON.stringify(insert[1])).not.toContain('tok-123')
    expect(decryptToken((insert[1] as string[])[2])).toBe('tok-123')
  })

  const settings = {
    project_ref: 'default',
    repo: 'acme/shop',
    token_enc: '',
    migrations_path: 'supabase/migrations',
    enabled: true,
    report_status: false,
    last_checked_at: null,
    last_error: null,
  }
  const branchRow = {
    id: 'br_x',
    name: 'pr-5',
    status: 'MIGRATIONS_PASSED',
    status_detail: null,
    stack_ref: 'x',
    pr_number: 5,
    pr_state: { sha: 'a' },
  }
  const tables = (branches: unknown[]) =>
    vi.mocked(branchQuery).mockImplementation(async (sql: string) => {
      if (/FROM _socket_metadata.branch_github/.test(sql)) {
        return [{ ...settings, token_enc: encryptToken('tok') }] as any
      }
      if (/pr_number IS NOT NULL/.test(sql)) return branches as any
      return []
    })

  it('keeps a branch when the list is short but GitHub says the pull request is open', async () => {
    tables([branchRow])
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/pulls?') ? answer(200, []) : answer(200, { state: 'open' })
    )
    const result = await syncPullRequests('default')
    expect(result.removed).toBe(0)
    expect(deleteStackBranch).not.toHaveBeenCalled()
  })

  it('deletes the branch of a closed pull request', async () => {
    tables([branchRow])
    vi.mocked(getBranchRow).mockResolvedValue({ id: 'br_x' } as any)
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/pulls?') ? answer(200, []) : answer(200, { state: 'closed' })
    )
    await syncPullRequests('default')
    expect(deleteStackBranch).toHaveBeenCalledWith({ id: 'br_x' })
  })

  it('starts one branch per check and none while another is starting', async () => {
    const open = [1, 2, 3].map((n) => ({
      number: n,
      title: `t${n}`,
      html_url: `https://github.com/acme/shop/pull/${n}`,
      head: { ref: `b${n}`, sha: `s${n}` },
      base: { ref: 'main', sha: 'base' },
    }))
    fetchMock.mockImplementation(async () => answer(200, open))
    vi.mocked(createStackBranch).mockResolvedValue({ id: 'br_new' } as any)

    tables([])
    expect((await syncPullRequests('default')).created).toBe(1)
    expect(createStackBranch).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createStackBranch).mock.calls[0][0]).toMatchObject({
      projectRef: 'default',
      branchName: 'pr-1',
      gitBranch: 'b1',
    })
    // Never with production's data
    expect(vi.mocked(createStackBranch).mock.calls[0][0]).not.toHaveProperty('withData')

    vi.mocked(createStackBranch).mockClear()
    tables([{ ...branchRow, pr_number: 1, status: 'CREATING_PROJECT', pr_state: null }])
    expect((await syncPullRequests('default')).created).toBe(0)
    expect(createStackBranch).not.toHaveBeenCalled()
  })
})
