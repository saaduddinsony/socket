import type { S3Place, StorageJob } from '@/lib/api/self-hosted/storage-place'
import { formatBytes } from '@/lib/helpers'

const count = (files: number) =>
  `${files.toLocaleString('en-US')} ${files === 1 ? 'file' : 'files'}`

const number = (value: unknown) => (typeof value === 'number' ? value : 0)

export const describeFiles = (result: StorageJob['result']) =>
  `${count(number(result?.files))} (${formatBytes(number(result?.bytes))})`

/** What a move to a bucket that was checked is going to do. */
export function describeMove(result: StorageJob['result'], { bucket, endpoint }: S3Place) {
  const found = number(result?.found)
  return `Moving copies ${describeFiles(result)} to the bucket “${bucket}” at ${endpoint}.${
    found ? ` ${count(found)} of this project ${found === 1 ? 'is' : 'are'} in it already.` : ''
  }`
}

/** What is going on, in one line. */
export function describeStep(job: StorageJob): string {
  switch (job.step) {
    case 'check':
      return 'Trying the connection'
    case 'copy':
      return 'Copying files. Storage goes on working.'
    case 'finish':
      return 'Copying what is left and checking every file. Uploads and downloads wait for a moment.'
    case 'sweep':
      return 'Done. Looking for files that came in between.'
    case 'settle':
      return 'Taking files that a restore put back to the S3 bucket'
    case 'clear':
      return 'Removing the copy on this server'
    default:
      return 'Working'
  }
}

export function describeProgress(job: StorageJob): { text: string; percent: number } | null {
  const progress = job.progress
  if (!progress || progress.ofFiles === 0) return null
  const share = progress.ofBytes
    ? progress.bytes / progress.ofBytes
    : progress.files / progress.ofFiles
  const size = progress.ofBytes
    ? `, ${formatBytes(progress.bytes)} of ${formatBytes(progress.ofBytes)}`
    : ''
  return {
    text: `${progress.files.toLocaleString('en-US')} of ${count(progress.ofFiles)}${size}`,
    percent: Math.min(100, Math.round(share * 100)),
  }
}

/** What the last finished job came to, or null when there is nothing to say. */
export function describeResult(job: StorageJob, onS3: boolean): string | null {
  if (job.state !== 'done' || !job.result) return null
  if (job.kind === 'clear') {
    const kept = number(job.result.kept)
    return `${count(number(job.result.removed))} removed from this server.${
      kept ? ` ${count(kept)} stayed, because the S3 bucket does not hold them.` : ''
    }`
  }
  if (job.kind !== 'move') return null
  const before = number(job.result.missingBefore)
  return `Moved ${describeFiles(job.result)} ${onS3 ? 'to the S3 bucket' : 'back to this server'}. Each file was checked.${
    before
      ? ` ${count(before)} listed in the database were missing before the move already, so they could not be copied.`
      : ''
  }`
}
