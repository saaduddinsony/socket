// A branch for each open pull request of a GitHub repository.
//
// A project is given a repository and an access token. Once a minute Socket asks GitHub
// for the open pull requests. A new one gets a branch called "pr-<number>", and the SQL
// files the pull request adds under the migrations folder are run on that branch. The
// result is reported on the pull request as a commit status. When the pull request is
// closed or merged, its branch is deleted.
//
// Nothing here ever changes production. Carrying a pull request's changes to production
// is the same reviewed merge as for any branch.
//
// Socket asks GitHub; GitHub never calls Socket. So this works on a server that cannot be
// reached from the internet, and there is no address for a stranger to post to.

import crypto from 'node:crypto'

import { getProjectStack, getSocketProjectByRef } from '../metadata'
import { runSqlScript } from '../pg-tools'
import { defaultStack, runWithProjectStack } from '../project-stack'
import { executeQuery as executeProjectQuery } from '../query'
import {
  BranchError,
  branchQuery as query,
  createStackBranch,
  deleteStackBranch,
  getBranchRow,
} from './branches'

export const DEFAULT_MIGRATIONS_PATH = 'supabase/migrations'
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/
const CHECK_EVERY = 55 * 1000
const STATUS_CONTEXT = 'Socket branch'
/** A pull request with more new SQL files than this is refused, not half applied */
const MAX_FILES = 200
const MAX_FILE_BYTES = 5 * 1024 * 1024

export type PullRequestSettings = {
  project_ref: string
  repo: string
  has_token: boolean
  migrations_path: string
  enabled: boolean
  report_status: boolean
  last_checked_at: string | null
  last_error: string | null
}

export type PullRequestState = {
  /** The commit whose files were last looked at */
  sha?: string
  title?: string
  url?: string
  applied?: string[]
  /** Files that were changed after they had been run on the branch */
  changed?: string[]
  error?: string | null
  checked_at?: string
}

type SettingsRow = Omit<PullRequestSettings, 'has_token'> & { token_enc: string | null }

type OpenPullRequest = {
  number: number
  title: string
  html_url: string
  head: { ref: string; sha: string }
  base: { ref: string; sha: string }
}

type PrBranch = {
  id: string
  name: string
  status: string
  status_detail: string | null
  stack_ref: string | null
  pr_number: number
  pr_state: PullRequestState | null
}

// ---------------------------------------------------------------------------
// The token is kept encrypted with a key made from this server's JWT secret
// ---------------------------------------------------------------------------

function tokenKey() {
  const secret = defaultStack().jwtSecret
  if (!secret)
    throw new BranchError(500, 'This server has no JWT secret to protect the token with.')
  return crypto.createHash('sha256').update(`socket-github-token:${secret}`).digest()
}

export function encryptToken(token: string): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv)
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    body.toString('base64'),
  ].join(':')
}

export function decryptToken(stored: string): string {
  const [version, iv, tag, body] = stored.split(':')
  if (version !== 'v1' || !iv || !tag || !body) throw new Error('The saved token cannot be read.')
  const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(), Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString(
    'utf8'
  )
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

/** Another address is for GitHub Enterprise Server: https://<host>/api/v3 */
const apiBase = () =>
  (process.env.SOCKET_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')

export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

async function github<T>(
  token: string,
  path: string,
  init: { method?: string; body?: unknown; raw?: boolean } = {}
): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Accept: init.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'socket-branches',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(20000),
    })
  } catch {
    throw new GitHubError(502, 'GitHub could not be reached from this server.')
  }
  if (!response.ok) {
    const reasons: Record<number, string> = {
      401: 'GitHub refused the access token.',
      403: 'GitHub refused the request: the token lacks a permission, or too many requests were made.',
      404: 'GitHub does not show this repository to the token.',
    }
    throw new GitHubError(
      response.status,
      reasons[response.status] ?? `GitHub answered ${response.status}.`
    )
  }
  return (init.raw ? await response.text() : await response.json()) as T
}

const repoPath = (repo: string) => `/repos/${repo.split('/').map(encodeURIComponent).join('/')}`

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const SETTINGS_COLUMNS = `project_ref, repo, token_enc, migrations_path, enabled, report_status,
  last_checked_at, last_error`

async function settingsRow(projectRef: string): Promise<SettingsRow | null> {
  const rows = await query<SettingsRow>(
    `SELECT ${SETTINGS_COLUMNS} FROM _socket_metadata.branch_github WHERE project_ref = $1`,
    [projectRef]
  )
  return rows[0] ?? null
}

const publicSettings = ({ token_enc, ...row }: SettingsRow): PullRequestSettings => ({
  ...row,
  has_token: !!token_enc,
})

export async function getPullRequestSettings(
  projectRef: string
): Promise<PullRequestSettings | null> {
  const row = await settingsRow(projectRef)
  return row ? publicSettings(row) : null
}

export function cleanMigrationsPath(value: unknown): string {
  const path = String(value ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
  if (!path) return DEFAULT_MIGRATIONS_PATH
  if (path.length > 200 || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new BranchError(400, 'The migrations folder is not a valid path inside the repository.')
  }
  return path
}

export async function savePullRequestSettings(
  projectRef: string,
  input: {
    repo?: unknown
    token?: unknown
    migrations_path?: unknown
    enabled?: unknown
    report_status?: unknown
  }
): Promise<PullRequestSettings> {
  const project = await getSocketProjectByRef(projectRef)
  if (!project) throw new BranchError(404, 'Project not found')
  if (project.branch_of) {
    throw new BranchError(400, 'This is a branch. Connect the repository on its project.')
  }

  const current = await settingsRow(projectRef)
  const repo = String(input.repo ?? current?.repo ?? '').trim()
  if (!REPO_PATTERN.test(repo)) {
    throw new BranchError(400, 'Write the repository as owner/name, for example acme/shop.')
  }
  const migrationsPath = cleanMigrationsPath(input.migrations_path ?? current?.migrations_path)

  const newToken = typeof input.token === 'string' ? input.token.trim() : ''
  const token = newToken || (current?.token_enc ? decryptToken(current.token_enc) : '')
  if (!token) throw new BranchError(400, 'An access token for the repository is needed.')

  // Saved only when GitHub really shows the repository to this token
  try {
    await github(token, repoPath(repo))
  } catch (error) {
    if (error instanceof GitHubError) throw new BranchError(400, error.message)
    throw error
  }

  const enabled = input.enabled === undefined ? (current?.enabled ?? true) : input.enabled === true
  const reportStatus =
    input.report_status === undefined
      ? (current?.report_status ?? true)
      : input.report_status === true

  await query(
    `INSERT INTO _socket_metadata.branch_github
       (project_ref, repo, token_enc, migrations_path, enabled, report_status, last_error, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, NOW())
     ON CONFLICT (project_ref) DO UPDATE SET
       repo = EXCLUDED.repo, token_enc = EXCLUDED.token_enc,
       migrations_path = EXCLUDED.migrations_path, enabled = EXCLUDED.enabled,
       report_status = EXCLUDED.report_status, last_error = NULL, updated_at = NOW()`,
    [
      projectRef,
      repo,
      newToken ? encryptToken(newToken) : current!.token_enc,
      migrationsPath,
      enabled,
      reportStatus,
    ]
  )
  return (await getPullRequestSettings(projectRef))!
}

/** Forgets the repository and the token. The branches that exist stay until they are deleted. */
export async function removePullRequestSettings(projectRef: string) {
  await query(`DELETE FROM _socket_metadata.branch_github WHERE project_ref = $1`, [projectRef])
}

// ---------------------------------------------------------------------------
// What to do, worked out without touching anything
// ---------------------------------------------------------------------------

export const branchNameForPullRequest = (number: number) => `pr-${number}`

export type SyncPlan = {
  /** Open pull requests that have no branch yet */
  create: number[]
  /** Branches that are ready and whose pull request has commits not looked at yet */
  apply: number[]
  /** Branches whose pull request is no longer in the list of open ones */
  gone: number[]
}

export function planSync(
  open: Pick<OpenPullRequest, 'number' | 'head'>[],
  branches: Pick<PrBranch, 'pr_number' | 'status' | 'pr_state'>[]
): SyncPlan {
  const byNumber = new Map(branches.map((branch) => [branch.pr_number, branch]))
  const openNumbers = new Set(open.map((pr) => pr.number))
  return {
    create: open.filter((pr) => !byNumber.has(pr.number)).map((pr) => pr.number),
    apply: open
      .filter((pr) => {
        const branch = byNumber.get(pr.number)
        return (
          !!branch && branch.status === 'MIGRATIONS_PASSED' && branch.pr_state?.sha !== pr.head.sha
        )
      })
      .map((pr) => pr.number),
    gone: branches.filter((b) => !openNumbers.has(b.pr_number)).map((b) => b.pr_number),
  }
}

const isBeingMade = (status: string) =>
  status === 'CREATING_PROJECT' || status === 'RUNNING_MIGRATIONS'

type ComparedFile = { filename: string; status: string }

/**
 * The SQL files a pull request adds directly in the migrations folder, in the order they
 * run (by name, which starts with a timestamp), split into the ones still to run and the
 * ones that were changed after they had run.
 */
export function migrationFiles(
  files: ComparedFile[],
  migrationsPath: string,
  applied: string[] = []
): { toRun: string[]; changed: string[] } {
  const prefix = `${migrationsPath}/`
  const done = new Set(applied)
  const toRun: string[] = []
  const changed: string[] = []
  for (const file of files) {
    if (!file.filename.startsWith(prefix) || !file.filename.toLowerCase().endsWith('.sql')) continue
    if (file.filename.slice(prefix.length).includes('/')) continue
    if (file.status === 'removed') continue
    if (done.has(file.filename)) {
      if (file.status === 'modified' || file.status === 'changed') changed.push(file.filename)
    } else if (file.status === 'added' || file.status === 'renamed' || file.status === 'copied') {
      toRun.push(file.filename)
    }
  }
  return { toRun: toRun.sort(), changed: changed.sort() }
}

// ---------------------------------------------------------------------------
// The work
// ---------------------------------------------------------------------------

const shared = globalThis as unknown as { __socketPrSync?: Set<string> }
const running = () => (shared.__socketPrSync ??= new Set<string>())

async function prBranches(projectRef: string): Promise<PrBranch[]> {
  return query<PrBranch>(
    `SELECT id, name, status, status_detail, stack_ref, pr_number, pr_state
     FROM _socket_metadata.branches
     WHERE project_ref = $1 AND pr_number IS NOT NULL AND kind = 'stack'`,
    [projectRef]
  )
}

async function saveState(branchId: string, state: PullRequestState) {
  await query(`UPDATE _socket_metadata.branches SET pr_state = $2::jsonb WHERE id = $1`, [
    branchId,
    JSON.stringify({ ...state, checked_at: new Date().toISOString() }),
  ])
}

async function report(
  settings: SettingsRow,
  token: string,
  sha: string,
  state: 'pending' | 'success' | 'failure' | 'error',
  description: string
) {
  if (!settings.report_status) return
  // Best effort: a token that may only read must not stop the branch from being made
  await github(token, `${repoPath(settings.repo)}/statuses/${encodeURIComponent(sha)}`, {
    method: 'POST',
    body: { state, context: STATUS_CONTEXT, description: description.slice(0, 140) },
  }).catch(() => undefined)
}

async function listOpenPullRequests(settings: SettingsRow, token: string) {
  const all: OpenPullRequest[] = []
  for (let page = 1; page <= 3; page++) {
    const batch = await github<OpenPullRequest[]>(
      token,
      `${repoPath(settings.repo)}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`
    )
    all.push(...batch)
    if (batch.length < 100) break
  }
  return all
}

async function createFor(settings: SettingsRow, token: string, pr: OpenPullRequest) {
  try {
    const row = await createStackBranch({
      projectRef: settings.project_ref,
      branchName: branchNameForPullRequest(pr.number),
      gitBranch: pr.head.ref,
    })
    await query(
      `UPDATE _socket_metadata.branches SET pr_number = $2, pr_state = $3::jsonb WHERE id = $1`,
      [row.id, pr.number, JSON.stringify({ title: pr.title, url: pr.html_url })]
    )
    await report(settings, token, pr.head.sha, 'pending', 'A branch is being made on Socket')
  } catch (error: any) {
    await report(
      settings,
      token,
      pr.head.sha,
      'error',
      `No branch was made: ${error?.message ?? 'unknown reason'}`
    )
    throw error
  }
}

async function applyFor(
  settings: SettingsRow,
  token: string,
  pr: OpenPullRequest,
  branch: PrBranch
) {
  const previous = branch.pr_state ?? {}
  const applied = [...(previous.applied ?? [])]
  const state: PullRequestState = { ...previous, title: pr.title, url: pr.html_url, applied }

  try {
    const compared = await github<{ files?: ComparedFile[] }>(
      token,
      `${repoPath(settings.repo)}/compare/${encodeURIComponent(pr.base.sha)}...${encodeURIComponent(pr.head.sha)}?per_page=100`
    )
    const { toRun, changed } = migrationFiles(
      compared.files ?? [],
      settings.migrations_path,
      applied
    )
    if (toRun.length > MAX_FILES) {
      throw new BranchError(400, `The pull request adds more than ${MAX_FILES} SQL files.`)
    }

    const stack = await getProjectStack(branch.stack_ref!)
    for (const file of toRun) {
      const sql = await github<string>(
        token,
        `${repoPath(settings.repo)}/contents/${file.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(pr.head.sha)}`,
        { raw: true }
      )
      if (Buffer.byteLength(sql, 'utf8') > MAX_FILE_BYTES) {
        throw new BranchError(400, `${file} is larger than 5 MB.`)
      }
      try {
        // One file, one transaction: a file that fails leaves nothing of itself behind
        await runWithProjectStack(stack, () => runSqlScript(sql))
      } catch (error: any) {
        throw new BranchError(
          400,
          `${file} failed: ${String(error?.message ?? error).slice(0, 400)}`
        )
      }
      applied.push(file)
      await saveState(branch.id, { ...state, applied })
    }
    if (toRun.length) {
      await runWithProjectStack(stack, () =>
        executeProjectQuery({ query: `NOTIFY pgrst, 'reload schema'` })
      )
    }

    await saveState(branch.id, { ...state, sha: pr.head.sha, changed, error: null })
    const note = changed.length
      ? `. ${changed.length} file(s) changed after they ran: delete the branch to run them again`
      : ''
    await report(
      settings,
      token,
      pr.head.sha,
      'success',
      toRun.length
        ? `${toRun.length} migration file(s) ran on branch ${branch.name}${note}`
        : `Branch ${branch.name} is up to date${note}`
    )
  } catch (error: any) {
    const message = String(error?.message ?? error)
    // The commit counts as looked at, so the same failure is not repeated every minute.
    // A new commit, or "Check now" after deleting the branch, tries again.
    await saveState(branch.id, { ...state, sha: pr.head.sha, error: message })
    await report(settings, token, pr.head.sha, 'failure', message)
  }
}

async function removeFor(settings: SettingsRow, token: string, branch: PrBranch) {
  // Only when GitHub itself says the pull request is closed. A list that came back short
  // must never delete a branch.
  const pr = await github<{ state: string }>(
    token,
    `${repoPath(settings.repo)}/pulls/${branch.pr_number}`
  )
  if (pr.state !== 'closed') return false
  const row = await getBranchRow(branch.id)
  if (row) await deleteStackBranch(row)
  return true
}

export type SyncResult = { created: number; applied: number; removed: number; errors: string[] }

export async function syncPullRequests(projectRef: string): Promise<SyncResult> {
  const settings = await settingsRow(projectRef)
  if (!settings || !settings.token_enc) {
    throw new BranchError(400, 'No repository is connected to this project.')
  }
  if (running().has(projectRef)) throw new BranchError(409, 'A check is already running.')
  running().add(projectRef)

  const result: SyncResult = { created: 0, applied: 0, removed: 0, errors: [] }
  try {
    const token = decryptToken(settings.token_enc)
    const open = await listOpenPullRequests(settings, token)
    const branches = await prBranches(projectRef)
    const plan = planSync(open, branches)
    const prOf = new Map(open.map((pr) => [pr.number, pr]))
    const branchOf = new Map(branches.map((branch) => [branch.pr_number, branch]))

    for (const number of plan.gone) {
      await removeFor(settings, token, branchOf.get(number)!)
        .then((removed) => {
          if (removed) result.removed++
        })
        .catch((error) => result.errors.push(`#${number}: ${error?.message ?? error}`))
    }
    // One new branch per check, and none while another is still starting: a server with
    // little memory must not start a dozen databases in the same minute.
    const starting = branches.some((branch) => isBeingMade(branch.status))
    for (const number of starting ? [] : plan.create.slice(0, 1)) {
      await createFor(settings, token, prOf.get(number)!)
        .then(() => result.created++)
        .catch((error) => result.errors.push(`#${number}: ${error?.message ?? error}`))
    }
    for (const number of plan.apply) {
      await applyFor(settings, token, prOf.get(number)!, branchOf.get(number)!)
        .then(() => result.applied++)
        .catch((error) => result.errors.push(`#${number}: ${error?.message ?? error}`))
    }

    await query(
      `UPDATE _socket_metadata.branch_github SET last_checked_at = NOW(), last_error = $2
       WHERE project_ref = $1`,
      [projectRef, result.errors.length ? result.errors.join('\n').slice(0, 2000) : null]
    )
    return result
  } catch (error: any) {
    await query(
      `UPDATE _socket_metadata.branch_github SET last_checked_at = NOW(), last_error = $2
       WHERE project_ref = $1`,
      [projectRef, String(error?.message ?? error).slice(0, 2000)]
    ).catch(() => undefined)
    throw error
  } finally {
    running().delete(projectRef)
  }
}

/** Called by the scheduler. Each connected project is checked about once a minute. */
export async function syncAllPullRequests() {
  const due = await query<{ project_ref: string }>(
    `SELECT project_ref FROM _socket_metadata.branch_github
     WHERE enabled AND token_enc IS NOT NULL
       AND (last_checked_at IS NULL OR last_checked_at < NOW() - ($1 || ' milliseconds')::interval)`,
    [String(CHECK_EVERY)]
  )
  for (const { project_ref } of due) {
    await syncPullRequests(project_ref).catch((error) =>
      console.error(`Could not check the pull requests of ${project_ref}:`, error?.message ?? error)
    )
  }
}

export type PullRequestBranch = {
  id: string
  name: string
  status: string
  /** Why the branch could not be made, when it could not */
  detail: string | null
  project_ref: string | null
  number: number
  state: PullRequestState | null
}

export async function listPullRequestBranches(projectRef: string): Promise<PullRequestBranch[]> {
  return (await prBranches(projectRef))
    .sort((a, b) => a.pr_number - b.pr_number)
    .map((branch) => ({
      id: branch.id,
      name: branch.name,
      status: branch.status,
      detail: branch.status_detail,
      project_ref: branch.stack_ref,
      number: branch.pr_number,
      state: branch.pr_state,
    }))
}
