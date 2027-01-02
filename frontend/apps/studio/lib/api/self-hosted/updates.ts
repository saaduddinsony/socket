import { BackupUnavailableError, createBackup } from './backups'
import { callProvisioner, provisionerConfigured, ProvisionerError } from './project-stack'

// The same rules as provisioner/update-lib.mjs, which cannot be imported from here.
// updates.test.ts checks that the two agree.
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/
const MANIFEST_NAME = 'socket-release.json'
const DEFAULT_REPO = 'saaduddinsony/socket'

const HOUR = 60 * 60 * 1000
/** A found release is trusted this long before Studio asks again by itself. */
const CHECK_EVERY = 6 * HOUR
/** A failed check is retried sooner. */
const RETRY_AFTER = 10 * 60 * 1000

export type ReleaseInfo = {
  version: string
  publishedAt: string | null
  notes: string
  url: string | null
  /** Set when this release cannot be installed with the button from the running version */
  manualReason: string | null
}

export type UpdateJob = {
  state: 'idle' | 'running' | 'done' | 'failed'
  version?: string | null
  from?: string | null
  step?: string
  steps?: { step: string; at: string }[]
  error?: string | null
  /** After a failure: true when the server is back on the version it had */
  rolledBack?: boolean | null
  startedAt?: string | null
  finishedAt?: string | null
  /** What the owner should know after it, such as a file that stayed as they had changed it */
  note?: string | null
}

export type UpdateStatus = {
  currentVersion: string | null
  checkEnabled: boolean
  latest: ReleaseInfo | null
  updateAvailable: boolean
  checkedAt: string | null
  checkError: string | null
  canInstall: boolean
  cannotInstallReason: string | null
  job: UpdateJob
}

export class UpdateError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

type Shared = {
  check?: { at: number; latest: ReleaseInfo | null; error: string | null }
  /** The part of an update that Studio does itself, before the helper takes over */
  local?: UpdateJob
}
const shared = ((globalThis as any).__socketUpdates ??= {}) as Shared

export function compareVersions(a: unknown, b: unknown) {
  const parts = (value: unknown) => {
    const match = VERSION.exec(String(value ?? '').replace(/^v/, ''))
    return match ? match.slice(1).map(Number) : [-1, -1, -1]
  }
  const left = parts(a)
  const right = parts(b)
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

/** The address of the file that describes the newest release. */
export function latestReleaseUrl(
  repo = process.env.SOCKET_UPDATE_REPO || DEFAULT_REPO,
  mirror = process.env.SOCKET_UPDATE_MIRROR || ''
) {
  if (mirror) {
    const url = new URL(mirror)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('SOCKET_UPDATE_MIRROR must be a plain http or https address')
    }
    return `${url.href.replace(/\/+$/, '')}/latest/${MANIFEST_NAME}`
  }
  if (!REPO.test(repo) || repo.includes('..')) {
    throw new Error('SOCKET_UPDATE_REPO must be a GitHub repository such as owner/name')
  }
  return `https://github.com/${repo}/releases/latest/download/${MANIFEST_NAME}`
}

/** The same number as UPDATER_CONTRACT in provisioner/update-lib.mjs: what the updater of this image can install. */
export const UPDATER_CONTRACT = 2

export const currentVersion = () =>
  VERSION.test(process.env.SOCKET_VERSION ?? '') ? (process.env.SOCKET_VERSION as string) : null

export const updateCheckEnabled = () =>
  !['false', '0', 'off', 'no'].includes((process.env.SOCKET_UPDATE_CHECK ?? '').toLowerCase())

/** Turns the release file into what Studio shows. Throws when it is not one. */
export function parseRelease(manifest: any): ReleaseInfo {
  if (!manifest || typeof manifest !== 'object' || !VERSION.test(manifest.version ?? '')) {
    throw new Error('The release source did not answer with a release')
  }
  const url = typeof manifest.url === 'string' && /^https:\/\//.test(manifest.url) ? manifest.url : null
  let manualReason: string | null = null
  if (manifest.requires?.manual || Number(manifest.requires?.updater ?? 1) > UPDATER_CONTRACT) {
    manualReason = `Version ${manifest.version} needs a manual update. Follow the steps in its release notes.`
  }
  return {
    version: manifest.version,
    publishedAt: typeof manifest.published_at === 'string' ? manifest.published_at : null,
    notes: typeof manifest.notes === 'string' ? manifest.notes.slice(0, 20000) : '',
    url,
    manualReason,
  }
}

async function checkForUpdate(force: boolean, now = Date.now()) {
  if (!updateCheckEnabled()) return { latest: null, error: null, at: null as number | null }

  const cached = shared.check
  if (cached && !force) {
    const age = now - cached.at
    if (age < (cached.error ? RETRY_AFTER : CHECK_EVERY)) return cached
  }

  let latest: ReleaseInfo | null = cached?.latest ?? null
  let error: string | null = null
  try {
    const response = await fetch(latestReleaseUrl(), {
      redirect: 'follow',
      headers: { 'User-Agent': 'socket-studio' },
      signal: AbortSignal.timeout(10_000),
    })
    // No release has been published yet
    if (response.status === 404) latest = null
    else if (!response.ok) throw new Error(`The release source answered ${response.status}`)
    else latest = parseRelease(await response.json())
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    error = /abort|timeout|fetch failed|ENOTFOUND|ECONN/i.test(message)
      ? 'The release source could not be reached from this server.'
      : message
  }
  shared.check = { at: now, latest, error }
  return shared.check
}

async function readJob(): Promise<{ job: UpdateJob; helperReason: string | null }> {
  if (shared.local?.state === 'running') return { job: shared.local, helperReason: null }
  if (!provisionerConfigured()) {
    return {
      job: shared.local ?? { state: 'idle' },
      helperReason:
        'This install has no provisioner service. Update docker-compose.yml to the current release by hand once, and the button works from then on.',
    }
  }
  try {
    const job = await callProvisioner<UpdateJob>('GET', '/update')
    // A failure of Studio's own part is newer than whatever the helper last did
    return { job: shared.local?.state === 'failed' ? shared.local : job, helperReason: null }
  } catch (error) {
    const old = error instanceof ProvisionerError && error.status === 404
    return {
      job: shared.local ?? { state: 'idle' },
      helperReason: old
        ? 'The provisioner service runs an older version without the updater. Update by hand once, and the button works from then on.'
        : 'The provisioner service is not running, so updates cannot be installed right now.',
    }
  }
}

export async function getUpdateStatus({ refresh = false } = {}): Promise<UpdateStatus> {
  const [check, { job, helperReason }] = await Promise.all([checkForUpdate(refresh), readJob()])
  const current = currentVersion()
  const latest = check.latest
  const updateAvailable = !!latest && compareVersions(latest.version, current) > 0

  return {
    currentVersion: current,
    checkEnabled: updateCheckEnabled(),
    latest,
    updateAvailable,
    checkedAt: check.at ? new Date(check.at).toISOString() : null,
    checkError: check.error,
    canInstall: !helperReason && !latest?.manualReason,
    cannotInstallReason: helperReason ?? latest?.manualReason ?? null,
    job,
  }
}

/**
 * Starts an update to the newest release: backs up the database, then hands over to the
 * helper, which carries the update through while Studio itself is replaced.
 */
export async function startUpdate({ version, backup = true }: { version: unknown; backup?: boolean }) {
  if (typeof version !== 'string' || !VERSION.test(version)) {
    throw new UpdateError(400, 'The version must look like 1.2.3')
  }
  const status = await getUpdateStatus({ refresh: true })
  if (status.job.state === 'running') throw new UpdateError(409, 'An update is already running')
  if (!status.latest || status.latest.version !== version) {
    throw new UpdateError(
      409,
      status.checkError ?? `Version ${version} is not the newest release. Check for updates again.`
    )
  }
  if (!status.updateAvailable) throw new UpdateError(409, `This server already runs ${version}`)
  if (!status.canInstall) throw new UpdateError(409, status.cannotInstallReason ?? 'Not available')

  const job: UpdateJob = {
    state: 'running',
    version,
    from: status.currentVersion,
    step: backup ? 'Backing up the database' : 'Starting the updater',
    startedAt: new Date().toISOString(),
  }
  shared.local = job

  void (async () => {
    try {
      // The updater needs the name: going back from a failed update restores from it
      const made = backup ? await createBackup('manual') : null
      job.step = 'Starting the updater'
      await callProvisioner('POST', '/update', { version, backup: made?.name ?? '' })
      // From here on the helper reports the progress
      shared.local = undefined
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The update could not be started'
      job.state = 'failed'
      job.finishedAt = new Date().toISOString()
      // Nothing on the server was changed yet
      job.rolledBack = true
      job.error =
        error instanceof BackupUnavailableError || job.step === 'Backing up the database'
          ? `The backup before the update failed, so nothing was changed: ${message}`
          : message
    }
  })()

  return job
}

export function resetUpdatesForTests() {
  shared.check = undefined
  shared.local = undefined
}
