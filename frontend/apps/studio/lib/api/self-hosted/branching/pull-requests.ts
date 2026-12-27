// A branch for each open pull request of a GitHub repository.
//
// A project is given a repository and an access token. Once a minute Socket asks GitHub
// for the open pull requests. A new one gets a branch called "pr-<number>", and the SQL
// files the pull request adds under the migrations folder are run on that branch. The
// result is reported on the pull request as a commit status. When the pull request is
// closed or merged, its branch is deleted.
//
// Who may have SQL run here: nothing of a pull request runs until a person says yes in the
// dashboard, and that yes is for one commit only. A project can choose to let pull requests
// from a branch of the connected repository itself run without the yes (only people who may
// push to the repository can open those). A pull request from a fork can be opened by anyone
// on a public repository and always needs the yes. A pull request branch never gets
// production's rows, users or files. The SQL runs as the
// database's ordinary owner role, not as a superuser: it cannot read or write files on the
// server, start programs or become another role. It can use extensions that make web
// requests (pg_net, http) where they are installed; that is not closed here.
//
// Nothing here ever changes production. Carrying a pull request's changes to production
// is the same reviewed merge as for any branch.
//
// Socket asks GitHub; GitHub never calls Socket. So this works on a server that cannot be
// reached from the internet, and there is no address for a stranger to post to.

import { getProjectStack, getSocketProjectByRef } from '../metadata'
import { Readable } from 'node:stream'

import { restoreSql } from '../pg-tools'
import { runWithProjectStack, type ProjectStack } from '../project-stack'
import { executeQuery as executeProjectQuery } from '../query'
import { readSecret, storeSecret } from '../server-keys'
import {
  BranchError,
  branchQuery as query,
  createStackBranch,
  deleteStackBranch,
  getBranchRow,
  isGenuineBranch,
} from './branches'

export const DEFAULT_MIGRATIONS_PATH = 'supabase/migrations'
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/
const CHECK_EVERY = 55 * 1000
const STATUS_CONTEXT = 'Socket branch'
/** A pull request with more new SQL files than this is refused, not half applied */
const MAX_FILES = 200
const MAX_FILE_BYTES = 5 * 1024 * 1024
export const DEFAULT_MAX_BRANCHES = 3
const MAX_BRANCHES_CEILING = 20
/** The role a pull request's SQL runs as. Not a superuser in the Postgres image Socket uses. */
const MIGRATION_ROLE = 'postgres'
/** A statement that runs longer is stopped, so a runaway query does not go on for hours */
const STATEMENT_LIMIT = "SET statement_timeout = '5min';\n"

export type PullRequestSettings = {
  project_ref: string
  repo: string
  has_token: boolean
  migrations_path: string
  enabled: boolean
  report_status: boolean
  /** Pull requests from a branch of the repository itself run without a yes. Off by default. */
  auto_run_own: boolean
  /** How many pull request branches this project may have at once */
  max_branches: number
  /** Pull requests that have no branch, or whose newest commit has not run, and why */
  waiting: WaitingPullRequest[]
  last_checked_at: string | null
  last_error: string | null
}

export type WaitingPullRequest = {
  number: number
  title: string
  url: string
  author: string
  sha: string
  /** 'approval': from a fork, needs a yes. 'limit': the project has its number of branches. */
  reason: 'approval' | 'limit'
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

type Approvals = Record<string, string> | null

type SettingsRow = Omit<PullRequestSettings, 'has_token' | 'waiting'> & {
  token_enc: string | null
  waiting: WaitingPullRequest[] | null
  /** Pull request number to the one commit a person said yes to */
  approvals: Approvals
}

type OpenPullRequest = {
  number: number
  title: string
  html_url: string
  user?: { login?: string } | null
  head: { ref: string; sha: string; repo?: { full_name?: string } | null }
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
// The token is sealed for one project, one repository and what may run without a yes, so a
// row that was changed outside the dashboard has no token and nothing runs from it. A yes
// is sealed for its pull request the same way. See server-keys.ts.
// ---------------------------------------------------------------------------

type TokenOwner = Pick<SettingsRow, 'project_ref' | 'repo' | 'migrations_path' | 'auto_run_own'>

const tokenPurpose = (row: TokenOwner) =>
  `github-token:${JSON.stringify([row.project_ref, row.repo, row.migrations_path, row.auto_run_own === true])}`
const approvalPurpose = (row: Pick<SettingsRow, 'project_ref' | 'repo'>, number: string) =>
  `github-approval:${JSON.stringify([row.project_ref, row.repo, number])}`

export const encryptToken = (token: string, owner: TokenOwner) =>
  storeSecret(token, tokenPurpose(owner))

export function decryptToken(stored: string, owner: TokenOwner): string {
  const token = readSecret(stored, tokenPurpose(owner))
  if (token === undefined) {
    throw new BranchError(409, 'The saved access token cannot be read. Enter it again and save.')
  }
  return token
}

const sealApprovals = (row: Pick<SettingsRow, 'project_ref' | 'repo'>, approvals: Approvals) =>
  Object.fromEntries(
    Object.entries(approvals ?? {}).map(([number, sha]) => [
      number,
      storeSecret(sha, approvalPurpose(row, number)),
    ])
  )

const openApprovals = (row: SettingsRow): Approvals =>
  Object.fromEntries(
    Object.entries(row.approvals ?? {}).flatMap(([number, sealed]) => {
      const sha = readSecret(sealed, approvalPurpose(row, number))
      return sha === undefined ? [] : [[number, sha]]
    })
  )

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
  max_branches, auto_run_own, waiting, approvals, last_checked_at, last_error`

async function settingsRow(projectRef: string): Promise<SettingsRow | null> {
  const rows = await query<SettingsRow>(
    `SELECT ${SETTINGS_COLUMNS} FROM _socket_metadata.branch_github WHERE project_ref = $1`,
    [projectRef]
  )
  return rows[0] ? { ...rows[0], approvals: openApprovals(rows[0]) } : null
}

const publicSettings = ({ token_enc, approvals, ...row }: SettingsRow): PullRequestSettings => ({
  ...row,
  waiting: row.waiting ?? [],
  max_branches: row.max_branches ?? DEFAULT_MAX_BRANCHES,
  auto_run_own: row.auto_run_own === true,
  has_token: !!token_enc,
})

export function cleanMaxBranches(value: unknown, fallback = DEFAULT_MAX_BRANCHES): number {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > MAX_BRANCHES_CEILING) {
    throw new BranchError(
      400,
      `The number of branches is a whole number from 1 to ${MAX_BRANCHES_CEILING}.`
    )
  }
  return number
}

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
    max_branches?: unknown
    auto_run_own?: unknown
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
  const maxBranches = cleanMaxBranches(input.max_branches, current?.max_branches)
  // A yes was given for a commit of one repository. It does not carry over to another.
  const sameRepo = !!current && current.repo.toLowerCase() === repo.toLowerCase()

  const newToken = typeof input.token === 'string' ? input.token.trim() : ''
  const token = newToken || (current?.token_enc ? decryptToken(current.token_enc, current) : '')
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
  // Only an explicit true turns it on, and it does not carry over to another repository
  const autoRunOwn =
    input.auto_run_own === undefined
      ? sameRepo && current!.auto_run_own === true
      : input.auto_run_own === true
  const owner = {
    project_ref: projectRef,
    repo,
    migrations_path: migrationsPath,
    auto_run_own: autoRunOwn,
  }

  await query(
    `INSERT INTO _socket_metadata.branch_github
       (project_ref, repo, token_enc, migrations_path, enabled, report_status, max_branches,
        approvals, auto_run_own, waiting, last_error, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, '[]'::jsonb, NULL, NOW())
     ON CONFLICT (project_ref) DO UPDATE SET
       repo = EXCLUDED.repo, token_enc = EXCLUDED.token_enc,
       migrations_path = EXCLUDED.migrations_path, enabled = EXCLUDED.enabled,
       report_status = EXCLUDED.report_status, max_branches = EXCLUDED.max_branches,
       approvals = EXCLUDED.approvals, auto_run_own = EXCLUDED.auto_run_own, last_error = NULL, updated_at = NOW()`,
    [
      projectRef,
      repo,
      encryptToken(token, owner),
      migrationsPath,
      enabled,
      reportStatus,
      maxBranches,
      JSON.stringify(sealApprovals(owner, sameRepo ? current!.approvals : {})),
      autoRunOwn,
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

/**
 * A pull request whose branch is in the connected repository itself was pushed by someone
 * who may write to that repository. One from a fork can come from anyone.
 */
export function isFromTheRepository(pr: Pick<OpenPullRequest, 'head'>, repo: string): boolean {
  const from = pr.head.repo?.full_name
  return typeof from === 'string' && from.toLowerCase() === repo.toLowerCase()
}

/** Whether the newest commit of a pull request may have its SQL run */
export function mayRun(
  pr: Pick<OpenPullRequest, 'number' | 'head'>,
  { repo, approvals, autoRunOwn }: RunRules
): boolean {
  if (approvals?.[String(pr.number)] === pr.head.sha) return true
  return autoRunOwn === true && isFromTheRepository(pr, repo)
}

export type RunRules = {
  repo: string
  approvals?: Record<string, string> | null
  /** Let pull requests from a branch of the repository itself run without a yes */
  autoRunOwn?: boolean
}

export type SyncPlan = {
  /** Open pull requests that get a branch now */
  create: number[]
  /** Branches that are ready and whose pull request has commits not looked at yet */
  apply: number[]
  /** Branches whose pull request is no longer in the list of open ones */
  gone: number[]
  /** Pull requests nothing is done for, and why */
  waiting: { number: number; reason: WaitingPullRequest['reason'] }[]
}

export function planSync(
  open: Pick<OpenPullRequest, 'number' | 'head'>[],
  branches: Pick<PrBranch, 'pr_number' | 'status' | 'pr_state'>[],
  { maxBranches, ...rules }: RunRules & { maxBranches: number }
): SyncPlan {
  const byNumber = new Map(branches.map((branch) => [branch.pr_number, branch]))
  const openNumbers = new Set(open.map((pr) => pr.number))
  const plan: SyncPlan = { create: [], apply: [], gone: [], waiting: [] }

  plan.gone = branches.filter((b) => !openNumbers.has(b.pr_number)).map((b) => b.pr_number)
  // A branch that is about to be deleted still holds its place until it is gone
  let room = maxBranches - branches.length

  for (const pr of open) {
    const branch = byNumber.get(pr.number)
    const allowed = mayRun(pr, rules)
    if (!branch) {
      if (!allowed) plan.waiting.push({ number: pr.number, reason: 'approval' })
      else if (room > 0) {
        plan.create.push(pr.number)
        room--
      } else plan.waiting.push({ number: pr.number, reason: 'limit' })
      continue
    }
    if (branch.status !== 'MIGRATIONS_PASSED' || branch.pr_state?.sha === pr.head.sha) continue
    if (allowed) plan.apply.push(pr.number)
    else plan.waiting.push({ number: pr.number, reason: 'approval' })
  }
  return plan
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
  const rows = await query<PrBranch & { project_ref: string; signature: string | null }>(
    `SELECT id, project_ref, signature, name, status, status_detail, stack_ref, pr_number, pr_state
     FROM _socket_metadata.branches
     WHERE project_ref = $1 AND pr_number IS NOT NULL AND kind = 'stack'`,
    [projectRef]
  )
  return rows.filter(isGenuineBranch)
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

/**
 * Runs one file of a pull request on a branch, as the database's ordinary owner role and
 * never as a superuser, in one transaction. psql is told to refuse its own backslash
 * commands, so the file cannot start a program on the Studio side either.
 */
async function runMigration(stack: ProjectStack, sql: string) {
  if (stack.kind !== 'stack') throw new BranchError(409, 'The stack of this branch is gone.')
  const address = new URL('postgres://localhost')
  address.hostname = stack.postgresHost
  address.port = String(stack.postgresPort)
  address.username = MIGRATION_ROLE
  address.password = stack.postgresPassword
  address.pathname = `/${stack.postgresDatabase}`
  await runWithProjectStack(stack, () =>
    restoreSql(Readable.from([Buffer.from(STATEMENT_LIMIT + sql, 'utf8')]), undefined, {
      connectionString: address.toString(),
    })
  )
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
        await runMigration(stack, sql)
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
    const token = decryptToken(settings.token_enc, settings)
    const open = await listOpenPullRequests(settings, token)
    const branches = await prBranches(projectRef)
    const maxBranches = settings.max_branches ?? DEFAULT_MAX_BRANCHES
    const plan = planSync(open, branches, {
      repo: settings.repo,
      approvals: settings.approvals,
      autoRunOwn: settings.auto_run_own === true,
      maxBranches,
    })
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

    // What waits, for the page. GitHub is told once per commit, not every minute.
    const told = new Set((settings.waiting ?? []).map((entry) => `${entry.number}:${entry.sha}`))
    const waiting: WaitingPullRequest[] = plan.waiting.map(({ number, reason }) => {
      const pr = prOf.get(number)!
      return {
        number,
        reason,
        title: String(pr.title ?? '').slice(0, 300),
        url: pr.html_url,
        author: String(pr.user?.login ?? '').slice(0, 100),
        sha: pr.head.sha,
      }
    })
    for (const entry of waiting) {
      if (told.has(`${entry.number}:${entry.sha}`)) continue
      await report(
        settings,
        token,
        entry.sha,
        'pending',
        entry.reason === 'approval'
          ? 'Waiting for a yes in the Socket dashboard before any SQL runs'
          : `Waiting: this project already has its ${maxBranches} pull request branches`
      )
    }
    // Forget a yes whose pull request is closed
    const openNumbers = new Set(open.map((pr) => String(pr.number)))
    const approvals = Object.fromEntries(
      Object.entries(settings.approvals ?? {}).filter(([number]) => openNumbers.has(number))
    )
    await query(
      `UPDATE _socket_metadata.branch_github SET waiting = $2::jsonb, approvals = $3::jsonb
       WHERE project_ref = $1`,
      [projectRef, JSON.stringify(waiting), JSON.stringify(sealApprovals(settings, approvals))]
    )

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

/**
 * A person's yes for one commit of a pull request from a fork. The commit must still be the
 * newest one: a yes for what was read must not cover what was pushed afterwards.
 */
export async function approvePullRequest(projectRef: string, number: unknown, sha: unknown) {
  const settings = await settingsRow(projectRef)
  if (!settings || !settings.token_enc) {
    throw new BranchError(400, 'No repository is connected to this project.')
  }
  if (!Number.isInteger(number) || (number as number) < 1 || typeof sha !== 'string' || !sha) {
    throw new BranchError(400, 'Name the pull request and the commit that was looked at.')
  }
  const waiting = (settings.waiting ?? []).some(
    (entry) => entry.number === number && entry.reason === 'approval'
  )
  if (!waiting) throw new BranchError(409, 'This pull request is not waiting for a yes.')
  const token = decryptToken(settings.token_enc, settings)
  let pr: { state: string; head: { sha: string } }
  try {
    pr = await github(token, `${repoPath(settings.repo)}/pulls/${number}`)
  } catch (error) {
    if (error instanceof GitHubError) throw new BranchError(502, error.message)
    throw error
  }
  if (pr.state !== 'open') throw new BranchError(409, 'This pull request is not open any more.')
  if (pr.head.sha !== sha) {
    throw new BranchError(
      409,
      'The pull request has a newer commit than the one shown. Look at it again, then say yes.'
    )
  }
  await query(
    `UPDATE _socket_metadata.branch_github
     SET approvals = COALESCE(approvals, '{}'::jsonb) || jsonb_build_object($2::text, $3::text)
     WHERE project_ref = $1`,
    [projectRef, String(number), storeSecret(sha, approvalPurpose(settings, String(number)))]
  )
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
