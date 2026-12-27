import type { BackupFile, BackupJob, BackupJobStep } from '@/lib/api/self-hosted/backups'

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

export function formatSize(bytes: number) {
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`
}

/** How far a step is, from 0 to 100, or null when it has nothing to count. */
export function stepPercent(step: BackupJobStep): number | null {
  if (step.state === 'done') return 100
  if (step.state !== 'running') return null
  if (step.percent !== undefined) return Math.max(0, Math.min(100, Math.round(step.percent)))
  if (!step.total || step.done === undefined) return null
  return Math.max(0, Math.min(100, Math.round((step.done / step.total) * 100)))
}

/** What a step has done so far, in words: "42 of 87 tables, 1.2 MB". */
export function stepDetail(step: BackupJobStep): string {
  if (step.state === 'skipped' || step.state === 'failed') return step.note ?? ''
  if (step.state === 'waiting' || step.done === undefined || !step.unit) return step.note ?? ''
  const count =
    step.unit === 'bytes'
      ? step.total
        ? `${formatSize(step.done)} of ${formatSize(step.total)}`
        : formatSize(step.done)
      : step.total && step.state === 'running'
        ? `${step.done.toLocaleString()} of ${step.total.toLocaleString()} ${step.unit}`
        : `${step.done.toLocaleString()} ${step.unit}`
  const size = step.unit !== 'bytes' && step.bytes ? `, ${formatSize(step.bytes)}` : ''
  return `${count}${size}${step.note ? `. ${step.note}` : ''}`
}

const TITLES: Record<BackupJob['type'], [running: string, done: string, failed: string]> = {
  backup: ['Backing up', 'Backup finished', 'The backup failed'],
  restore: ['Restoring', 'Restore finished', 'The restore failed'],
  undo: ['Undoing the restore', 'The restore was undone', 'Undoing the restore failed'],
}

export function jobTitle(job: BackupJob) {
  const [running, done, failed] = TITLES[job.type] ?? TITLES.backup
  return job.state === 'running' ? running : job.state === 'done' ? done : failed
}

/** A finished job stays on the page for a while, so that its result is seen. */
export function showJob(job: BackupJob | null, now: Date) {
  if (!job) return false
  if (job.state === 'running') return true
  const ended = new Date(job.finishedAt ?? job.startedAt).getTime()
  return now.getTime() - ended < (job.state === 'failed' ? 24 * 60 : 10) * 60 * 1000
}

export function whatIsInside(backup: BackupFile) {
  if (!backup.local) return 'Database and files'
  if (!backup.files) return `Database, ${formatSize(backup.sizeBytes)}`
  const files = backup.files.count === 1 ? '1 file' : `${backup.files.count.toLocaleString()} files`
  return `Database, ${formatSize(backup.sizeBytes)} · ${files}, ${formatSize(backup.files.bytes)}`
}
