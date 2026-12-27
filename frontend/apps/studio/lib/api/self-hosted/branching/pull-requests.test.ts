import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../metadata', () => ({
  getProjectStack: vi.fn(),
  getSocketProjectByRef: vi.fn(async () => ({ ref: 'default', branch_of: null })),
}))
vi.mock('../pg-tools', () => ({ restoreSql: vi.fn() }))
vi.mock('../query', () => ({ executeQuery: vi.fn(async () => ({ data: [] })) }))
vi.mock('../project-stack', () => ({
  runWithProjectStack: (_stack: unknown, fn: () => unknown) => fn(),
  runWithDefaultStack: (fn: () => unknown) => fn(),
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
    isGenuineBranch: () => true,
  }
})

import { branchQuery, createStackBranch, deleteStackBranch, getBranchRow } from './branches'
import {
  cleanMigrationsPath,
  decryptToken,
  encryptToken,
  approvePullRequest,
  cleanMaxBranches,
  mayRun,
  migrationFiles,
  planSync,
  savePullRequestSettings,
  syncPullRequests,
} from './pull-requests'
import { ensureServerKeys, forgetServerKeysForTests, isSealedRecord } from '../server-keys'

let dir: string
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-requests-'))
  vi.stubEnv('SOCKET_BACKUP_DIR', dir)
  vi.stubEnv('PG_META_CRYPTO_KEY', 'an-env-key-of-more-than-16-characters')
  forgetServerKeysForTests()
  await ensureServerKeys()
})
afterAll(() => {
  forgetServerKeysForTests()
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

const pr = (number: number, sha: string, from = 'acme/shop') => ({
  number,
  head: { ref: `b${number}`, sha, repo: { full_name: from } },
})
const rules = { repo: 'acme/shop', approvals: {}, maxBranches: 3, autoRunOwn: true }

describe('planSync', () => {
  it('makes a branch for a pull request from the repository that has none', () => {
    expect(planSync([pr(1, 'a')], [], rules)).toEqual({
      create: [1],
      apply: [],
      gone: [],
      waiting: [],
    })
  })

  it('looks at a ready branch again only when the pull request has a new commit', () => {
    const branches = [
      { pr_number: 1, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'a' } },
      { pr_number: 2, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'old' } },
      { pr_number: 3, status: 'CREATING_PROJECT', pr_state: null },
      { pr_number: 4, status: 'MIGRATIONS_FAILED', pr_state: null },
    ]
    const plan = planSync([pr(1, 'a'), pr(2, 'new'), pr(3, 'x'), pr(4, 'y')], branches, {
      ...rules,
      maxBranches: 10,
    })
    expect(plan).toMatchObject({ create: [], apply: [2], gone: [], waiting: [] })
  })

  it('names the branches whose pull request is not open any more', () => {
    const branches = [{ pr_number: 9, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'a' } }]
    expect(planSync([], branches, rules).gone).toEqual([9])
  })

  it('does nothing for a pull request from a fork until a person said yes', () => {
    const fork = pr(5, 'a', 'stranger/shop')
    expect(planSync([fork], [], rules)).toMatchObject({
      create: [],
      waiting: [{ number: 5, reason: 'approval' }],
    })
    expect(planSync([fork], [], { ...rules, approvals: { '5': 'a' } }).create).toEqual([5])
  })

  it('asks again when a fork pushes a commit after the yes', () => {
    const branches = [{ pr_number: 5, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'a' } }]
    const plan = planSync([pr(5, 'b', 'stranger/shop')], branches, {
      ...rules,
      approvals: { '5': 'a' },
    })
    expect(plan.apply).toEqual([])
    expect(plan.waiting).toEqual([{ number: 5, reason: 'approval' }])
  })

  it('treats a pull request whose source repository is gone as a fork', () => {
    const orphan = { number: 6, head: { ref: 'x', sha: 'a', repo: null } }
    expect(planSync([orphan], [], rules).waiting).toEqual([{ number: 6, reason: 'approval' }])
  })

  it('never has more branches than the project may have', () => {
    const branches = [
      { pr_number: 1, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'a' } },
      { pr_number: 2, status: 'MIGRATIONS_PASSED', pr_state: { sha: 'b' } },
    ]
    const plan = planSync([pr(1, 'a'), pr(2, 'b'), pr(3, 'c'), pr(4, 'd')], branches, rules)
    expect(plan.create).toEqual([3])
    expect(plan.waiting).toEqual([{ number: 4, reason: 'limit' }])
  })

  it('keeps the place of a branch until it is really deleted', () => {
    const branches = [1, 2, 3].map((n) => ({
      pr_number: n,
      status: 'MIGRATIONS_PASSED',
      pr_state: { sha: 's' },
    }))
    const plan = planSync([pr(2, 's'), pr(3, 's'), pr(4, 'd')], branches, rules)
    expect(plan.gone).toEqual([1])
    expect(plan.create).toEqual([])
  })
})

describe('mayRun', () => {
  it('asks for every pull request unless the project chose otherwise', () => {
    expect(mayRun(pr(1, 'a'), { repo: 'acme/shop' })).toBe(false)
    expect(mayRun(pr(1, 'a'), { repo: 'acme/shop', approvals: { '1': 'a' } })).toBe(true)
    expect(planSync([pr(1, 'a')], [], { repo: 'acme/shop', maxBranches: 3 })).toMatchObject({
      create: [],
      waiting: [{ number: 1, reason: 'approval' }],
    })
  })

  it('compares the repository without regard to letter case', () => {
    expect(mayRun(pr(1, 'a', 'Acme/Shop'), { repo: 'acme/shop', autoRunOwn: true })).toBe(true)
    expect(mayRun(pr(1, 'a', 'acme/shop-fork'), { repo: 'acme/shop', autoRunOwn: true })).toBe(
      false
    )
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

const owner = {
  project_ref: 'default',
  repo: 'acme/shop',
  migrations_path: 'supabase/migrations',
  auto_run_own: true,
}

describe('the saved token', () => {
  it('is not stored as it was typed, and reads back the same', () => {
    const stored = encryptToken('github_pat_example', owner)
    expect(stored).not.toContain('github_pat_example')
    expect(decryptToken(stored, owner)).toBe('github_pat_example')
    expect(encryptToken('github_pat_example', owner)).not.toBe(stored)
  })

  it('is refused when it was tampered with', () => {
    const stored = encryptToken('abc', owner)
    expect(() => decryptToken(stored.slice(0, -4) + 'zzzz', owner)).toThrow('Enter it again')
  })

  it('is no use for another repository, project, folder or run setting', () => {
    const stored = encryptToken('abc', owner)
    for (const change of [
      { repo: 'stranger/shop' },
      { project_ref: 'other' },
      { migrations_path: 'evil' },
      { auto_run_own: false },
    ]) {
      expect(() => decryptToken(stored, { ...owner, ...change })).toThrow('Enter it again')
    }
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
    expect(decryptToken((insert[1] as string[])[2], { ...owner, auto_run_own: false })).toBe(
      'tok-123'
    )
  })

  const settings = {
    project_ref: 'default',
    repo: 'acme/shop',
    token_enc: '',
    migrations_path: 'supabase/migrations',
    enabled: true,
    report_status: false,
    max_branches: 3,
    auto_run_own: true,
    waiting: [],
    approvals: {},
    last_checked_at: null,
    last_error: null,
  }
  const branchRow = {
    id: 'br_x',
    project_ref: 'default',
    signature: null,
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
        return [{ ...settings, token_enc: encryptToken('tok', owner) }] as any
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
      head: { ref: `b${n}`, sha: `s${n}`, repo: { full_name: 'acme/shop' } },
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
  it('takes a yes only for the newest commit of an open pull request', async () => {
    vi.mocked(branchQuery).mockImplementation(async (sql: string) =>
      /FROM _socket_metadata.branch_github/.test(sql)
        ? ([
            {
              ...settings,
              token_enc: encryptToken('tok', owner),
              waiting: [{ number: 5, reason: 'approval', sha: 'new' }],
            },
          ] as any)
        : []
    )
    await expect(approvePullRequest('default', 6, 'new')).rejects.toThrow('not waiting')
    fetchMock.mockResolvedValue(answer(200, { state: 'open', head: { sha: 'new' } }))
    await expect(approvePullRequest('default', 5, 'old')).rejects.toThrow('newer commit')
    const writes = () =>
      vi.mocked(branchQuery).mock.calls.filter(([sql]) => /SET approvals/.test(sql))
    expect(writes()).toEqual([])

    await approvePullRequest('default', 5, 'new')
    const saved = writes()[0][1] as string[]
    expect(saved.slice(0, 2)).toEqual(['default', '5'])
    expect(isSealedRecord(saved[2])).toBe(true)

    fetchMock.mockResolvedValue(answer(200, { state: 'closed', head: { sha: 'new' } }))
    await expect(approvePullRequest('default', 5, 'new')).rejects.toThrow('not open')
  })

  it('runs nothing of a fork and tells GitHub once that it waits', async () => {
    const fork = {
      number: 5,
      title: 'x',
      html_url: 'https://github.com/acme/shop/pull/5',
      user: { login: 'stranger' },
      head: { ref: 'p', sha: 'f1', repo: { full_name: 'stranger/shop' } },
      base: { ref: 'main', sha: 'base' },
    }
    fetchMock.mockImplementation(async () => answer(200, [fork]))
    tables([])
    const result = await syncPullRequests('default')
    expect(result).toMatchObject({ created: 0, applied: 0 })
    expect(createStackBranch).not.toHaveBeenCalled()
    const saved = vi.mocked(branchQuery).mock.calls.find(([sql]) => /SET waiting/.test(sql))!
    expect(JSON.parse((saved[1] as string[])[1])).toEqual([
      expect.objectContaining({ number: 5, reason: 'approval', author: 'stranger', sha: 'f1' }),
    ])
  })
})

describe('cleanMaxBranches', () => {
  it('keeps the number within 1 to 20', () => {
    expect(cleanMaxBranches(undefined)).toBe(3)
    expect(cleanMaxBranches(5)).toBe(5)
    expect(() => cleanMaxBranches(0)).toThrow()
    expect(() => cleanMaxBranches(21)).toThrow()
    expect(() => cleanMaxBranches(1.5)).toThrow()
  })
})
