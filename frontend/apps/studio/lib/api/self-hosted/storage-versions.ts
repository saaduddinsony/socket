// Old versions of stored files, and the clean-up rule that removes them.
//
// The Storage service keeps the versions and runs the rule itself (the same API as
// Supabase's object versioning and lifecycle policies, so supabase-js works against it).
// Studio only talks to that API with the project's service key. The one thing it adds is
// the preview: before a rule is saved, a read-only query counts what the rule would
// delete right now.

import { currentStack } from './project-stack'
import { executeQuery } from './query'

export type VersioningStatus = 'DISABLED' | 'ENABLED' | 'SUSPENDED'

export type FileVersion = {
  versionId: string
  /** Null for a delete marker */
  size: number | null
  mimeType: string | null
  createdAt: string | null
  /** When a newer version took its place. Null for the current version */
  archivedAt: string | null
  isCurrent: boolean
  isDeleteMarker: boolean
}

export type DeletedFile = {
  path: string
  /** The version id of the delete marker. Removing it brings the file back */
  markerVersionId: string
  deletedAt: string | null
}

export type CleanupRule = {
  enabled: boolean
  /** A version must have been replaced for at least this many days */
  days: number
  /** This many of the newest old versions of each file are always kept. Null keeps none */
  keep: number | null
}

export type CleanupPreview = {
  /** Old versions the rule would delete if it ran now */
  versions: number
  /** Leftover "this file was deleted" entries it would remove with them */
  deleteMarkers: number
  bytes: number
  files: number
  /** A few of the files concerned, largest first */
  examples: { path: string; versions: number; bytes: number }[]
  /** All old versions in the bucket, for comparison */
  totalVersions: number
  totalBytes: number
}

export type CleanupRun = {
  nextRunAt: string | null
  lastRunAt: string | null
  lastError: string | null
  versionsDeleted: number | null
  bytesDeleted: number | null
}

export class StorageVersionsError extends Error {
  status: number
  code: string
  constructor(message: string, status = 400, code = 'Error') {
    super(message)
    this.status = status
    this.code = code
  }
}

export const RULE_ID = 'socket-clean-up'
export const MAX_DAYS = 3650
export const MAX_KEEP = 100

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)

/** A file path inside a bucket: no empty parts, no dot parts, no control characters. */
export function cleanPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) {
    throw new StorageVersionsError('Give the path of a file')
  }
  const parts = value.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..' || /[\u0000-\u001f]/.test(part))) {
    throw new StorageVersionsError('That is not the path of a file')
  }
  return value
}

export function cleanVersionId(value: unknown): string {
  if (!isUuid(value)) throw new StorageVersionsError('Give the id of a version')
  return value.toLowerCase()
}

/** Checks a rule sent by the dashboard. Whole numbers only, within what Storage accepts. */
export function cleanRule(input: unknown): CleanupRule {
  const body = (input ?? {}) as Record<string, unknown>
  const days = body.days
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new StorageVersionsError(`Days must be a whole number from 1 to ${MAX_DAYS}`)
  }
  const keep = body.keep ?? null
  if (
    keep !== null &&
    (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 1 || keep > MAX_KEEP)
  ) {
    throw new StorageVersionsError(`Versions to keep must be a whole number from 1 to ${MAX_KEEP}`)
  }
  return { enabled: body.enabled === true, days, keep: keep as number | null }
}

type StorageRule = {
  id?: string
  status?: string
  filter?: unknown
  noncurrentVersionExpiration?: { noncurrentDays?: number; newerNoncurrentVersions?: number }
}

/** The rule in the words of the Storage API. */
export function toStorageRules(rule: CleanupRule): { rules: StorageRule[] } {
  return {
    rules: [
      {
        id: RULE_ID,
        status: rule.enabled ? 'Enabled' : 'Disabled',
        filter: {},
        noncurrentVersionExpiration: {
          noncurrentDays: rule.days,
          ...(rule.keep === null ? {} : { newerNoncurrentVersions: rule.keep }),
        },
      },
    ],
  }
}

/**
 * Reads what Storage holds. The dashboard edits one rule. Rules set another way (with
 * supabase-js, for example) are counted in `others`, and the dashboard then refuses to
 * save over them without being told to.
 */
export function fromStorageRules(payload: unknown): { rule: CleanupRule | null; others: number } {
  const rules = Array.isArray((payload as any)?.rules) ? ((payload as any).rules as StorageRule[]) : []
  const usable = (rule: StorageRule) =>
    Number.isInteger(rule.noncurrentVersionExpiration?.noncurrentDays) &&
    (rule.status === 'Enabled' || rule.status === 'Disabled')
  const own = rules.find((rule) => rule.id === RULE_ID && usable(rule)) ?? rules.find(usable)
  if (!own) return { rule: null, others: rules.length }
  const expiry = own.noncurrentVersionExpiration!
  return {
    rule: {
      enabled: own.status === 'Enabled',
      days: expiry.noncurrentDays!,
      keep: Number.isInteger(expiry.newerNoncurrentVersions) ? expiry.newerNoncurrentVersions! : null,
    },
    others: rules.length - 1,
  }
}

type StorageObjectRow = {
  name?: string
  version?: string
  metadata?: { size?: number; mimetype?: string } | null
  created_at?: string
  archived_at?: string | null
  is_delete_marker?: boolean
}

/** Newest first: the current version, then old ones by the time they were replaced. */
export function toVersions(rows: StorageObjectRow[], path: string): FileVersion[] {
  return rows
    .filter((row) => row.name === path && typeof row.version === 'string')
    .map((row) => ({
      versionId: row.version!,
      size: row.is_delete_marker ? null : Number(row.metadata?.size ?? 0),
      mimeType: row.metadata?.mimetype ?? null,
      createdAt: row.created_at ?? null,
      archivedAt: row.archived_at ?? null,
      isCurrent: !row.archived_at,
      isDeleteMarker: row.is_delete_marker === true,
    }))
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      return (b.archivedAt ?? '').localeCompare(a.archivedAt ?? '')
    })
}

async function storage(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  const stack = currentStack()
  let response: Response
  try {
    response = await fetch(`${stack.apiUrl}/storage/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${stack.serviceKey}`,
        apikey: stack.serviceKey,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new StorageVersionsError('The Storage service did not answer', 503, 'Unreachable')
  }
  const text = await response.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!response.ok) {
    const status = Number(data?.statusCode) || response.status
    throw new StorageVersionsError(
      data?.message || `The Storage service answered ${response.status}`,
      status >= 400 && status < 600 ? status : 400,
      data?.code || data?.error || 'Error'
    )
  }
  return data
}

const bucketPath = (bucket: string) => `/bucket/${encodeURIComponent(bucket)}`
const objectPath = (bucket: string, path: string) =>
  `/object/${encodeURIComponent(bucket)}/${path.split('/').map(encodeURIComponent).join('/')}`

/**
 * Whether this project's Storage service keeps versions at all. A project stack made
 * before this feature runs Storage without the switch, and says so when asked.
 */
export async function versioningAvailable(bucket: string): Promise<boolean> {
  try {
    await storage('GET', `${bucketPath(bucket)}/lifecycle`)
    return true
  } catch (error) {
    if (!(error instanceof StorageVersionsError)) throw error
    if (error.code === 'NoSuchLifecycleConfiguration') return true
    if (error.code === 'FeatureNotEnabled') return false
    throw error
  }
}

export async function bucketStatus(bucket: string): Promise<VersioningStatus> {
  const data = await storage('GET', bucketPath(bucket))
  const status = data?.versioning_status
  return status === 'ENABLED' || status === 'SUSPENDED' ? status : 'DISABLED'
}

/** Turns keeping versions on, or pauses it. Storage has no way back to "never on". */
export async function setBucketStatus(bucket: string, status: unknown) {
  if (status !== 'ENABLED' && status !== 'SUSPENDED') {
    throw new StorageVersionsError('The status is ENABLED or SUSPENDED')
  }
  const current = await storage('GET', bucketPath(bucket))
  // The update call wants the visibility again: send back what the bucket has
  await storage('PUT', bucketPath(bucket), {
    public: current?.public === true,
    versioning_status: status,
  })
  return bucketStatus(bucket)
}

export async function listVersions(bucket: string, path: string): Promise<FileVersion[]> {
  const data = await storage('POST', `/object/list-v2/${encodeURIComponent(bucket)}`, {
    prefix: path,
    exactMatch: true,
    noncurrentVersions: 'include',
    deleteMarkers: 'include',
    limit: 1000,
  })
  return toVersions(Array.isArray(data?.objects) ? data.objects : [], path)
}

/** Files whose newest entry says "deleted": they can still be brought back. */
export async function listDeleted(bucket: string, limit = 200): Promise<DeletedFile[]> {
  const data = await storage('POST', `/object/list-v2/${encodeURIComponent(bucket)}`, {
    prefix: '',
    deleteMarkers: 'only',
    limit: Math.min(Math.max(limit, 1), 1000),
  })
  const rows: StorageObjectRow[] = Array.isArray(data?.objects) ? data.objects : []
  return rows
    .filter((row) => row.is_delete_marker && !row.archived_at && row.name && row.version)
    .map((row) => ({
      path: row.name!,
      markerVersionId: row.version!,
      deletedAt: row.created_at ?? null,
    }))
    .sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''))
}

/**
 * Makes an old version the current one again. Storage copies that version onto its own
 * path: the content becomes a new current version, what was current until now moves into
 * the history, and the restored version stays there too. Nothing is deleted.
 *
 * Only while the bucket keeps versions. In a paused bucket the copy could overwrite
 * current content that has no version of its own.
 */
export async function restoreVersion(bucket: string, path: string, versionId: string) {
  if ((await bucketStatus(bucket)) !== 'ENABLED') {
    throw new StorageVersionsError(
      'Keeping old versions is paused for this bucket. Turn it on again first, so that what the file holds now is kept as well.',
      409,
      'VersioningPaused'
    )
  }
  const versions = await listVersions(bucket, path)
  const target = versions.find((version) => version.versionId === versionId)
  if (!target) throw new StorageVersionsError('That version no longer exists', 404, 'NoSuchVersion')
  if (target.isDeleteMarker) {
    throw new StorageVersionsError('That entry marks a delete and holds no content')
  }
  if (target.isCurrent) throw new StorageVersionsError('That version is the current one already')
  await storage(
    'POST',
    '/object/copy',
    { bucketId: bucket, sourceKey: path, destinationKey: path, sourceVersionId: versionId },
    { 'x-upsert': 'true' }
  )
}

/** Removes one old version for good. Never the current content of a file. */
export async function deleteVersion(bucket: string, path: string, versionId: string) {
  const versions = await listVersions(bucket, path)
  const target = versions.find((version) => version.versionId === versionId)
  if (!target) throw new StorageVersionsError('That version no longer exists', 404, 'NoSuchVersion')
  if (target.isCurrent && !target.isDeleteMarker) {
    throw new StorageVersionsError(
      'That is the current version. Delete the file itself in the file list instead.'
    )
  }
  await storage('DELETE', `${objectPath(bucket, path)}?versionId=${encodeURIComponent(versionId)}`)
}

/** Brings a deleted file back by removing the entry that says it was deleted. */
export async function undoDelete(bucket: string, path: string, markerVersionId: string) {
  const versions = await listVersions(bucket, path)
  const marker = versions.find((version) => version.versionId === markerVersionId)
  if (!marker || !marker.isDeleteMarker || !marker.isCurrent) {
    throw new StorageVersionsError('That file is not deleted any more', 409, 'NotDeleted')
  }
  await storage(
    'DELETE',
    `${objectPath(bucket, path)}?versionId=${encodeURIComponent(markerVersionId)}`
  )
}

/** A link that downloads one version of a file. It works for five minutes. */
export async function versionDownloadUrl(bucket: string, path: string, versionId: string) {
  const data = await storage('POST', `/object/sign/${objectPath(bucket, path).slice('/object/'.length)}`, {
    expiresIn: 300,
    versionId,
  })
  const signed = typeof data?.signedURL === 'string' ? data.signedURL : ''
  if (!signed) throw new StorageVersionsError('Storage gave no link for that version', 502, 'NoLink')
  const name = path.split('/').pop() ?? 'file'
  const separator = signed.includes('?') ? '&' : '?'
  return `${currentStack().publicUrl}/storage/v1${signed}${separator}download=${encodeURIComponent(name)}`
}

export async function readRule(bucket: string) {
  try {
    return fromStorageRules(await storage('GET', `${bucketPath(bucket)}/lifecycle`))
  } catch (error) {
    if (error instanceof StorageVersionsError && error.code === 'NoSuchLifecycleConfiguration') {
      return { rule: null, others: 0 }
    }
    throw error
  }
}

export async function saveRule(bucket: string, rule: CleanupRule, replaceOthers: boolean) {
  const { others } = await readRule(bucket)
  if (others > 0 && !replaceOthers) {
    throw new StorageVersionsError(
      'This bucket has more clean-up rules, set outside the dashboard. Saving replaces all of them.',
      409,
      'OtherRules'
    )
  }
  await storage('PUT', `${bucketPath(bucket)}/lifecycle`, toStorageRules(rule))
}

export async function removeRule(bucket: string) {
  try {
    await storage('DELETE', `${bucketPath(bucket)}/lifecycle`)
  } catch (error) {
    if (error instanceof StorageVersionsError && error.code === 'NoSuchLifecycleConfiguration') return
    throw error
  }
}

// An old version matches when it was replaced more than `days` ago and at least `keep`
// newer old versions of the same file exist. This is the rule Storage applies; the query
// only counts, it changes nothing.
const MATCHING = `
  with old as (
    select name,
           is_delete_marker,
           archived_at,
           coalesce((metadata->>'size')::bigint, 0) as size,
           row_number() over (partition by name order by archived_at desc, version desc) - 1 as newer
    from storage.objects
    where bucket_id = $1 and archived_at is not null
  ),
  hit as (
    select * from old
    where archived_at < now() - make_interval(days => $2::int)
      and ($3::int is null or newer >= $3::int)
  )`

export async function previewRule(bucket: string, rule: CleanupRule): Promise<CleanupPreview> {
  const parameters = [bucket, rule.days, rule.keep]
  const totals = await executeQuery<Record<string, string | number>>({
    query: `${MATCHING}
      select (select count(*) from hit where not is_delete_marker) as versions,
             (select count(*) from hit where is_delete_marker) as markers,
             (select coalesce(sum(size), 0) from hit) as bytes,
             (select count(distinct name) from hit where not is_delete_marker) as files,
             (select count(*) from old where not is_delete_marker) as total_versions,
             (select coalesce(sum(size), 0) from old) as total_bytes`,
    parameters,
    readOnly: true,
  })
  if (totals.error) throw new StorageVersionsError(totals.error.message, 500, 'Database')
  const examples = await executeQuery<Record<string, string | number>>({
    query: `${MATCHING}
      select name, count(*) as versions, coalesce(sum(size), 0) as bytes
      from hit where not is_delete_marker
      group by name order by sum(size) desc, name limit 5`,
    parameters,
    readOnly: true,
  })
  if (examples.error) throw new StorageVersionsError(examples.error.message, 500, 'Database')
  const row = totals.data[0] ?? {}
  return {
    versions: Number(row.versions ?? 0),
    deleteMarkers: Number(row.markers ?? 0),
    bytes: Number(row.bytes ?? 0),
    files: Number(row.files ?? 0),
    examples: examples.data.map((example) => ({
      path: String(example.name),
      versions: Number(example.versions),
      bytes: Number(example.bytes),
    })),
    totalVersions: Number(row.total_versions ?? 0),
    totalBytes: Number(row.total_bytes ?? 0),
  }
}

/** How much the old versions of a bucket take, and how many files are deleted but kept. */
export async function historyUsage(bucket: string) {
  const result = await executeQuery<Record<string, string | number>>({
    query: `
      select count(*) filter (where archived_at is not null and not is_delete_marker) as versions,
             coalesce(sum((metadata->>'size')::bigint) filter (where archived_at is not null), 0) as bytes,
             count(*) filter (where archived_at is null and is_delete_marker) as deleted
      from storage.objects where bucket_id = $1`,
    parameters: [bucket],
    readOnly: true,
  })
  if (result.error) throw new StorageVersionsError(result.error.message, 500, 'Database')
  const row = result.data[0] ?? {}
  return {
    versions: Number(row.versions ?? 0),
    bytes: Number(row.bytes ?? 0),
    deletedFiles: Number(row.deleted ?? 0),
  }
}

/** When Storage last ran the rule of this bucket, and what it removed. */
export async function lastRun(bucket: string): Promise<CleanupRun | null> {
  const result = await executeQuery<Record<string, any>>({
    query: `
      select next_run_at, last_completed_at, last_error, last_result
      from storage.bucket_lifecycle_states where bucket_id = $1`,
    parameters: [bucket],
    readOnly: true,
  })
  // A Storage version without that table has never run a rule
  if (result.error || result.data.length === 0) return null
  const row = result.data[0]
  const counters = row.last_result?.counters ?? null
  return {
    nextRunAt: row.next_run_at ?? null,
    lastRunAt: row.last_completed_at ?? null,
    lastError: row.last_error ? String(row.last_error) : null,
    versionsDeleted: counters ? Number(counters.objectVersionsDeleted ?? 0) : null,
    bytesDeleted: counters ? Number(counters.bytesDeleted ?? 0) : null,
  }
}
