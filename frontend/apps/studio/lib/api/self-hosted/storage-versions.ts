// Old versions of stored files, and the rule that cleans them up.
//
// Storage keeps the versions and runs the rule itself. A bucket is in one of three states:
//   DISABLED   replacing or deleting a file is final (how every bucket starts)
//   ENABLED    the copy that was there before stays as an old version
//   SUSPENDED  old versions stay, new changes are final again
// A bucket never goes back to DISABLED.
//
// In storage.objects the current copy of a file has no `archived_at`. Old versions have one,
// the time they were replaced. Deleting a file adds a row without content, a delete marker.
//
// The rule only ever removes rows with an `archived_at`: never the current copy of a file.

import { currentStack } from './project-stack'
import { executeQuery } from './query'

export type VersioningStatus = 'DISABLED' | 'ENABLED' | 'SUSPENDED'

/** Remove an old version this many days after it was replaced, except the newest `keep`. */
export type CleanUpRule = { days: number; keep: number }

export const CLEAN_UP_RULE_ID = 'socket-clean-up'
export const MAX_CLEAN_UP_DAYS = 3650
/** Storage counts at most 100 newer versions */
export const MAX_CLEAN_UP_KEEP = 100

export class StorageVersionsError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

const NOT_AVAILABLE =
  "This project's Storage service was started before old versions of files were available. It gets them when its containers are updated to this release."

function wholeNumber(value: unknown): number | undefined {
  const text =
    typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  return /^\d{1,6}$/.test(text) ? Number(text) : undefined
}

export function parseCleanUpRule(input: { days?: unknown; keep?: unknown }): CleanUpRule {
  const days = wholeNumber(input.days)
  const keep = input.keep === undefined || input.keep === '' ? 0 : wholeNumber(input.keep)
  if (days === undefined || days < 1 || days > MAX_CLEAN_UP_DAYS) {
    throw new StorageVersionsError(
      400,
      `Days must be a whole number from 1 to ${MAX_CLEAN_UP_DAYS}`
    )
  }
  if (keep === undefined || keep > MAX_CLEAN_UP_KEEP) {
    throw new StorageVersionsError(
      400,
      `The number of old versions to keep must be a whole number from 0 to ${MAX_CLEAN_UP_KEEP}`
    )
  }
  return { days, keep }
}

type LifecycleRule = {
  id?: string
  status: 'Enabled' | 'Disabled'
  noncurrentVersionExpiration?: {
    noncurrentDays: number
    newerNoncurrentVersions?: number
  }
  abortIncompleteMultipartUpload?: unknown
}
export type LifecycleConfiguration = { rules: LifecycleRule[] }

export function toLifecycleConfiguration({ days, keep }: CleanUpRule) {
  return {
    rules: [
      {
        id: CLEAN_UP_RULE_ID,
        status: 'Enabled' as const,
        filter: {},
        noncurrentVersionExpiration: {
          noncurrentDays: days,
          ...(keep > 0 ? { newerNoncurrentVersions: keep } : {}),
        },
      },
    ],
  }
}

/**
 * The rule in the dashboard's terms. `other` is true when the bucket has rules that this
 * page cannot show, set with an S3 client for example. They must not be shown as "no rule".
 */
export function fromLifecycleConfiguration(
  configuration: LifecycleConfiguration | null | undefined
): {
  rule: CleanUpRule | null
  other: boolean
} {
  const rules = configuration?.rules ?? []
  if (rules.length === 0) return { rule: null, other: false }
  const [only] = rules
  if (
    rules.length === 1 &&
    only.status === 'Enabled' &&
    only.noncurrentVersionExpiration &&
    !only.abortIncompleteMultipartUpload
  ) {
    const { noncurrentDays, newerNoncurrentVersions } = only.noncurrentVersionExpiration
    return {
      rule: { days: noncurrentDays, keep: newerNoncurrentVersions ?? 0 },
      other: false,
    }
  }
  return { rule: null, other: true }
}

/** Storage counts whole days in UTC: a version goes at midnight after its last full day. */
export function cleanUpCutoff(now: Date, days: number): string {
  const dayMs = 24 * 60 * 60 * 1000
  return new Date((Math.floor(now.getTime() / dayMs) - days) * dayMs).toISOString()
}

/**
 * What the rule would remove now. The same choice as Storage makes when it runs the rule
 * (buildEvaluateNoncurrentLifecyclePageStatement): old rows before the cutoff that have at
 * least `keep` newer old rows. Parameters: bucket, cutoff, keep.
 */
export const CLEAN_UP_PREVIEW_SQL = `
  with old as (
    select name, version, is_delete_marker, archived_at, metadata,
      rank() over (partition by name order by archived_at desc) - 1 as newer
    from storage.objects
    where bucket_id = $1 and archived_at is not null and name <> ''
  ), going as (
    select * from old
    where archived_at < $2::timestamptz and version is distinct from '' and newer >= $3::int
  ), alive as (
    select distinct name from storage.objects
    where bucket_id = $1 and not is_delete_marker
      and (archived_at is null or version not in (select version from going where version is not null))
  )
  select
    (select count(*) from going where not is_delete_marker)::int as versions,
    (select coalesce(sum((metadata->>'size')::bigint), 0) from going)::text as bytes,
    (select count(distinct name) from going
      where not is_delete_marker and name not in (select name from alive))::int as last_copies`

export type CleanUpPreview = {
  /** Old versions that would be removed now */
  versions: number
  bytes: number
  /** Deleted files that could not be brought back afterwards */
  lastCopies: number
}

async function rows<T>(query: string, parameters: unknown[]): Promise<T[]> {
  const { data, error } = await executeQuery<T>({ query, parameters })
  if (error)
    throw new StorageVersionsError(500, `Could not read the Storage tables: ${error.message}`)
  return data ?? []
}

export async function previewCleanUp(bucket: string, rule: CleanUpRule): Promise<CleanUpPreview> {
  const [row] = await rows<{
    versions: number
    bytes: string
    last_copies: number
  }>(CLEAN_UP_PREVIEW_SQL, [bucket, cleanUpCutoff(new Date(), rule.days), rule.keep])
  return {
    versions: row?.versions ?? 0,
    bytes: Number(row?.bytes ?? 0),
    lastCopies: row?.last_copies ?? 0,
  }
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/** A request to the Storage service of the current project, as its service role. */
async function storageRequest(method: string, path: string, body?: unknown, headers = {}) {
  const { apiUrl, serviceKey } = currentStack()
  try {
    return await fetch(`${apiUrl}/storage/v1${path}`, {
      method,
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new StorageVersionsError(503, 'The Storage service does not answer')
  }
}

async function failure(response: Response): Promise<StorageVersionsError> {
  const answer = await response.json().catch(() => ({}))
  if (answer?.code === 'FeatureNotEnabled') return new StorageVersionsError(409, NOT_AVAILABLE)
  const status = response.status >= 400 && response.status < 500 ? response.status : 502
  return new StorageVersionsError(
    status === 401 || status === 403 ? 502 : status,
    answer?.message || `Storage answered ${response.status}`
  )
}

async function storageJson<T>(method: string, path: string, body?: unknown, headers = {}) {
  const response = await storageRequest(method, path, body, headers)
  if (!response.ok) throw await failure(response)
  return (await response.json().catch(() => ({}))) as T
}

const bucketPath = (bucket: string) => `/bucket/${encodeURIComponent(bucket)}`

/** null when the bucket has no rule. Fails with 409 on a Storage service without versions. */
async function readLifecycle(bucket: string): Promise<LifecycleConfiguration | null> {
  const response = await storageRequest('GET', `${bucketPath(bucket)}/lifecycle`)
  if (response.ok) return (await response.json()) as LifecycleConfiguration
  const answer = await response
    .clone()
    .json()
    .catch(() => ({}))
  if (answer?.code === 'NoSuchLifecycleConfiguration') return null
  throw await failure(response)
}

export type BucketVersions = {
  /** False on a Storage service that was started without versions; `reason` says why */
  available: boolean
  reason?: string
  status: VersioningStatus
  rule: CleanUpRule | null
  /** The bucket has clean-up rules that were not made in the dashboard */
  otherRules: boolean
  oldVersions: { count: number; bytes: number }
  deletedFiles: number
  lastCleanUp: string | null
  nextCleanUp: string | null
  cleanUpError: string | null
}

const bucketStatus = async (bucket: string): Promise<VersioningStatus> =>
  (await storageJson<{ versioning_status?: VersioningStatus }>('GET', bucketPath(bucket)))
    .versioning_status ?? 'DISABLED'

export async function getBucketVersions(bucket: string): Promise<BucketVersions> {
  const status = await bucketStatus(bucket)
  const nothing: BucketVersions = {
    available: true,
    status,
    rule: null,
    otherRules: false,
    oldVersions: { count: 0, bytes: 0 },
    deletedFiles: 0,
    lastCleanUp: null,
    nextCleanUp: null,
    cleanUpError: null,
  }

  let lifecycle: LifecycleConfiguration | null
  try {
    lifecycle = await readLifecycle(bucket)
  } catch (error) {
    if (error instanceof StorageVersionsError && error.message === NOT_AVAILABLE) {
      return { ...nothing, available: false, reason: NOT_AVAILABLE }
    }
    throw error
  }

  const [totals] = await rows<{
    versions: number
    bytes: string
    deleted: number
  }>(
    `select
       count(*) filter (where archived_at is not null and not is_delete_marker)::int as versions,
       coalesce(sum((metadata->>'size')::bigint) filter (where archived_at is not null), 0)::text as bytes,
       count(*) filter (
         where archived_at is null and is_delete_marker and ${NOT_PLACEHOLDER}
       )::int as deleted
     from storage.objects where bucket_id = $1`,
    [bucket]
  )
  const [run] = lifecycle
    ? await rows<{
        last_run: string | null
        next_run: string | null
        error: string | null
      }>(
        `select last_completed_at as last_run, next_run_at as next_run, last_error->>'message' as error
         from storage.bucket_lifecycle_states where bucket_id = $1`,
        [bucket]
      )
    : []

  const { rule, other } = fromLifecycleConfiguration(lifecycle)
  return {
    ...nothing,
    rule,
    otherRules: other,
    oldVersions: {
      count: totals?.versions ?? 0,
      bytes: Number(totals?.bytes ?? 0),
    },
    deletedFiles: totals?.deleted ?? 0,
    lastCleanUp: run?.last_run ?? null,
    nextCleanUp: run?.next_run ?? null,
    cleanUpError: run?.error ?? null,
  }
}

export async function setVersioning(bucket: string, on: unknown): Promise<void> {
  if (typeof on !== 'boolean') throw new StorageVersionsError(400, '"on" must be true or false')
  // A bucket that never kept versions has nothing to pause, and Storage refuses that step
  if (!on && (await bucketStatus(bucket)) === 'DISABLED') return
  await storageJson('PUT', bucketPath(bucket), {
    versioning_status: on ? 'ENABLED' : 'SUSPENDED',
  })
}

export async function saveCleanUpRule(bucket: string, rule: CleanUpRule): Promise<void> {
  await storageJson('PUT', `${bucketPath(bucket)}/lifecycle`, toLifecycleConfiguration(rule))
}

export async function removeCleanUpRule(bucket: string): Promise<void> {
  await storageJson('DELETE', `${bucketPath(bucket)}/lifecycle`)
}

export type FileVersion = {
  versionId: string
  size: number | null
  mimeType: string | null
  /** When this copy was stored */
  createdAt: string
  /** When it was replaced or deleted. null for the current copy. */
  replacedAt: string | null
  current: boolean
  /** Not a copy but the moment the file was deleted */
  deletion: boolean
}

const VERSION_LIMIT = 200

/** Every copy of one file, newest first. */
export async function listFileVersions(bucket: string, path: string) {
  const found = await rows<{
    version: string
    size: string | null
    mimetype: string | null
    created_at: string
    archived_at: string | null
    is_delete_marker: boolean
  }>(
    `select version, metadata->>'size' as size, metadata->>'mimetype' as mimetype,
       created_at, archived_at, is_delete_marker
     from storage.objects
     where bucket_id = $1 and name = $2 and version is not null
     order by archived_at desc nulls first
     limit ${VERSION_LIMIT + 1}`,
    [bucket, path]
  )
  const versions: FileVersion[] = found.slice(0, VERSION_LIMIT).map((row) => ({
    versionId: row.version,
    size: row.size === null ? null : Number(row.size),
    mimeType: row.mimetype,
    createdAt: row.created_at,
    replacedAt: row.archived_at,
    current: row.archived_at === null,
    deletion: row.is_delete_marker,
  }))
  return { versions, more: found.length > VERSION_LIMIT }
}

export type DeletedFile = {
  path: string
  deletedAt: string
  /** The copy that restoring brings back. null when no copy is left. */
  versionId: string | null
  size: number | null
}

const DELETED_PAGE = 50

/** The file browser keeps an empty folder with a hidden file. Nobody deleted that one. */
const NOT_PLACEHOLDER = `name not like '%.emptyFolderPlaceholder'`

/** Files whose newest entry is a deletion, by name. `after` is the last path of the page before. */
export async function listDeletedFiles(bucket: string, { search = '', after = '' } = {}) {
  const found = await rows<{
    name: string
    deleted_at: string
    version: string | null
    size: string | null
  }>(
    `select marker.name, marker.created_at as deleted_at, copy.version, copy.size
     from storage.objects marker
     left join lateral (
       select version, metadata->>'size' as size from storage.objects old
       where old.bucket_id = marker.bucket_id and old.name = marker.name
         and old.archived_at is not null and not old.is_delete_marker and old.version is not null
       order by old.archived_at desc limit 1
     ) copy on true
     where marker.bucket_id = $1 and marker.archived_at is null and marker.is_delete_marker
       and marker.${NOT_PLACEHOLDER}
       and marker.name collate "C" > $2 and strpos(lower(marker.name), lower($3)) > 0
     order by marker.name collate "C"
     limit ${DELETED_PAGE + 1}`,
    [bucket, after, search]
  )
  const files: DeletedFile[] = found.slice(0, DELETED_PAGE).map((row) => ({
    path: row.name,
    deletedAt: row.deleted_at,
    versionId: row.version,
    size: row.size === null ? null : Number(row.size),
  }))
  return {
    files,
    next: found.length > DELETED_PAGE ? files[files.length - 1].path : null,
  }
}

async function findVersion(bucket: string, path: string, versionId: string) {
  const [row] = await rows<{
    archived_at: string | null
    is_delete_marker: boolean
  }>(
    `select archived_at, is_delete_marker from storage.objects
     where bucket_id = $1 and name = $2 and version = $3`,
    [bucket, path, versionId]
  )
  if (!row) {
    throw new StorageVersionsError(
      404,
      'This version no longer exists. It may have been cleaned up.'
    )
  }
  return row
}

export const RESTORE_WHILE_PAUSED =
  'Old versions are paused for this bucket, so bringing back a copy would replace the current file for good. Turn them on again first.'

/**
 * Makes an old version the current copy again, by copying it on top. The copy that was
 * current becomes an old version itself, so nothing is lost by restoring. That is only true
 * while versions are on, so restoring is refused while they are paused.
 */
export async function restoreVersion(bucket: string, path: string, versionId: string) {
  if ((await bucketStatus(bucket)) !== 'ENABLED') {
    throw new StorageVersionsError(409, RESTORE_WHILE_PAUSED)
  }
  const version = await findVersion(bucket, path, versionId)
  if (version.is_delete_marker) {
    throw new StorageVersionsError(
      400,
      'This entry records a deletion. It holds no copy of the file.'
    )
  }
  if (version.archived_at === null) {
    throw new StorageVersionsError(400, 'This version is the current one')
  }
  await storageJson(
    'POST',
    '/object/copy',
    {
      bucketId: bucket,
      sourceKey: path,
      sourceVersionId: versionId,
      destinationKey: path,
      copyMetadata: true,
    },
    { 'x-upsert': 'true' }
  )
}

/** Removes one old version for good. Never the current copy: that is what deleting the file does. */
export async function removeVersion(bucket: string, path: string, versionId: string) {
  const version = await findVersion(bucket, path, versionId)
  if (version.archived_at === null) {
    throw new StorageVersionsError(400, 'This version is the current one. Delete the file instead.')
  }
  await storageJson(
    'DELETE',
    `/object/${encodeURIComponent(bucket)}/${encodePath(path)}?versionId=${encodeURIComponent(versionId)}`
  )
}

/** The content of one version, to hand on as a download. */
export async function openVersion(bucket: string, path: string, versionId: string) {
  const response = await storageRequest(
    'GET',
    `/object/${encodeURIComponent(bucket)}/${encodePath(path)}?versionId=${encodeURIComponent(versionId)}`
  )
  if (!response.ok) throw await failure(response)
  return response
}
