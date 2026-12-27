import type { CleanUpPreview, CleanUpRule } from '@/lib/api/self-hosted/storage-versions'
import { formatBytes } from '@/lib/helpers'

const count = (number: number, one: string, many: string) =>
  `${number.toLocaleString('en-US')} ${number === 1 ? one : many}`

/** The rule in words, the same everywhere it is shown */
export function describeRule({ days, keep }: CleanUpRule): string {
  const when = `${count(days, 'day', 'days')} after they were replaced or deleted`
  if (keep === 0) return `Old versions are removed ${when}.`
  return `Old versions are removed ${when}, except the newest ${keep === 1 ? 'one' : keep} of each file.`
}

export function describePreview({ versions, bytes, lastCopies }: CleanUpPreview): string {
  if (versions === 0) return 'Nothing is old enough yet, so this rule removes nothing today.'
  const start = `This rule removes ${count(versions, 'old version', 'old versions')} (${formatBytes(bytes)}) as soon as it is saved.`
  if (lastCopies === 0) return start
  return `${start} After that, ${count(lastCopies, 'deleted file', 'deleted files')} can no longer be brought back.`
}

/** A whole number a person typed, or null when it is not one inside the limits */
export function readWholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\d{1,6}$/.test(text.trim())) return null
  const number = Number(text)
  return number >= min && number <= max ? number : null
}
