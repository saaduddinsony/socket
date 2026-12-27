import type { ReadCopy } from '@/lib/api/self-hosted/copies'

/** "3 seconds", for a delay. Rounded up: a copy is never shown as fresher than it is. */
export function formatBehind(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  if (seconds < 90) return `${seconds} second${seconds === 1 ? '' : 's'}`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 90) return `${minutes} minutes`
  const hours = Math.ceil(minutes / 60)
  return hours < 48 ? `${hours} hours` : `${Math.ceil(hours / 24)} days`
}

export type CopySummary = { label: string; tone: 'good' | 'waiting' | 'bad' }

/** What state a read copy is in, in a few words. The delay is an upper bound. */
export function describeCopy(copy: Pick<ReadCopy, 'state' | 'delay' | 'copying'>): CopySummary {
  switch (copy.state) {
    case 'copying': {
      const { doneBytes = 0, totalBytes = null } = copy.copying ?? {}
      const percent = totalBytes ? Math.min(99, Math.floor((doneBytes / totalBytes) * 100)) : null
      return { label: percent === null ? 'Being copied' : `Being copied, ${percent}%`, tone: 'waiting' }
    }
    case 'following': {
      const { delay } = copy
      if (!delay) return { label: 'Not measured', tone: 'waiting' }
      if (delay.upToDate) return { label: 'Up to date', tone: 'good' }
      if (delay.atMostMs === null) return { label: 'Behind', tone: 'waiting' }
      return {
        label: `At most ${formatBehind(delay.atMostMs)} behind`,
        tone: delay.atMostMs > 60_000 ? 'waiting' : 'good',
      }
    }
    case 'lost':
      return { label: 'Fell too far behind', tone: 'bad' }
    case 'paused':
      return { label: 'Paused with the project', tone: 'waiting' }
    default:
      return { label: 'Not answering', tone: 'bad' }
  }
}
