import type {
  CleanupPreview,
  CleanupRule,
  CleanupRun,
  DeletedFile,
  FileVersion,
  VersioningStatus,
} from '@/lib/api/self-hosted/storage-versions'
import { BASE_PATH } from '@/lib/constants'
import { formatBytes } from '@/lib/helpers'

export type { CleanupPreview, CleanupRule, CleanupRun, DeletedFile, FileVersion, VersioningStatus }

export type BucketHistory =
  | { available: false }
  | {
      available: true
      status: VersioningStatus
      usage: { versions: number; bytes: number; deletedFiles: number }
    }

export type CleanupState = { rule: CleanupRule | null; otherRules: number; run: CleanupRun | null }

export const historyKeys = {
  bucket: (ref?: string, bucket?: string) => ['file-history', ref, bucket] as const,
  versions: (ref?: string, bucket?: string, path?: string) =>
    ['file-history', ref, bucket, 'versions', path] as const,
  deleted: (ref?: string, bucket?: string) => ['file-history', ref, bucket, 'deleted'] as const,
  cleanup: (ref?: string, bucket?: string) => ['file-history', ref, bucket, 'cleanup'] as const,
}

/** Calls one of the dashboard's file history routes and returns its JSON, or throws its message. */
export async function historyRequest<T>(
  ref: string,
  bucket: string,
  route: 'versioning' | 'versions' | 'deleted' | 'cleanup',
  options: { method?: string; body?: unknown; query?: Record<string, string> } = {}
): Promise<T> {
  const query = options.query ? `?${new URLSearchParams(options.query).toString()}` : ''
  const response = await fetch(
    `${BASE_PATH}/api/platform/storage/${encodeURIComponent(ref)}/buckets/${encodeURIComponent(bucket)}/${route}${query}`,
    {
      method: options.method ?? 'GET',
      headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }
  )
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const error = new Error(data?.error?.message || data?.message || 'The request did not work')
    ;(error as Error & { code?: string }).code = data?.error?.code
    throw error
  }
  return data as T
}

export const statusLabel = (status: VersioningStatus) =>
  status === 'ENABLED' ? 'On' : status === 'SUSPENDED' ? 'Paused' : 'Off'

/** "3 old versions of 2 files, 1.2 MB" */
export function describePreview(preview: CleanupPreview): string {
  if (preview.versions === 0 && preview.deleteMarkers === 0) {
    return 'Right now this rule would delete nothing.'
  }
  const versions = `${preview.versions.toLocaleString()} old ${preview.versions === 1 ? 'version' : 'versions'}`
  const files = `${preview.files.toLocaleString()} ${preview.files === 1 ? 'file' : 'files'}`
  return `Right now this rule would delete ${versions} of ${files}, ${formatBytes(preview.bytes)} in all.`
}

/** What a saved rule does, in a sentence. */
export function describeRule(rule: CleanupRule): string {
  const days = `${rule.days} ${rule.days === 1 ? 'day' : 'days'}`
  const kept =
    rule.keep === null
      ? ''
      : `, except the ${rule.keep === 1 ? 'newest old version' : `${rule.keep} newest old versions`} of each file`
  return `Old versions are deleted ${days} after a newer version replaced them${kept}.`
}

/** True when the form asks for something else than what is saved. */
export function ruleChanged(saved: CleanupRule | null, form: CleanupRule): boolean {
  if (!saved) return true
  return saved.enabled !== form.enabled || saved.days !== form.days || saved.keep !== form.keep
}

export const whenText = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString() : 'Unknown'
