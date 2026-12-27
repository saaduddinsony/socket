import type { AlertSettings } from '@/lib/api/self-hosted/alerts'
import type { HealthStatus } from '@/lib/api/self-hosted/health'
import type { Severity } from '@/lib/api/self-hosted/health-checks'
import type { Issue } from '@/lib/api/self-hosted/issues'

export type { AlertSettings, HealthStatus, Issue, Severity }

export type IssuesAnswer = { issues: Issue[]; alerts: AlertSettings; status: HealthStatus }

export const SEVERITY_LABELS: Record<Severity, string> = {
  critical: 'Critical',
  warning: 'Warning',
  info: 'Note',
}

export const issuesUrl = (ref: string) => `/api/platform/issues?project=${encodeURIComponent(ref)}`

/** A link kept with an issue has :ref and :org where the project and organization go. */
export function issueHref(link: string | null, ref: string, org?: string): string | null {
  if (!link || !link.startsWith('/')) return null
  if (link.includes(':org') && !org) return null
  return link
    .replace(':ref', encodeURIComponent(ref))
    .replace(':org', encodeURIComponent(org ?? ''))
}

/** "3 hours", "2 days": how long a problem has lasted or lasted. */
export function lasted(openedAt: string, endedAt: string | null, now = Date.now()): string {
  const minutes = Math.max(
    0,
    Math.round(((endedAt ? Date.parse(endedAt) : now) - Date.parse(openedAt)) / 60000)
  )
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`
  return `${Math.round(hours / 24)} days`
}

/** What the list says about the alert of an issue. */
export function alertNote(issue: Pick<Issue, 'openAlert' | 'endAlert' | 'endedAt'>): string | null {
  if (issue.endedAt && issue.endAlert === 'sent')
    return 'Alerts sent when it began and when it ended'
  if (issue.openAlert === 'sent') return 'Alert sent'
  if (issue.openAlert) return `The alert did not get through: ${issue.openAlert}`
  return null
}

export function splitIssues(issues: Issue[]) {
  return {
    open: issues.filter((issue) => !issue.endedAt),
    ended: issues
      .filter((issue) => issue.endedAt)
      .sort((a, b) => Date.parse(b.endedAt!) - Date.parse(a.endedAt!)),
  }
}
