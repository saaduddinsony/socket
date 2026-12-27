// What the Connection pooler page keeps while someone edits it. Text fields stay text
// until they are saved; the server checks every value again.

import type { PoolerSettings, PoolerStatus } from '@/lib/api/self-hosted/pooler'

export type PoolerForm = {
  enabled: boolean
  outside: boolean
  poolSize: string
  maxClients: string
  transactionPort: string
  sessionPort: string
  allowedText: string
}

export function formFromStatus(status: PoolerStatus): PoolerForm {
  const { settings } = status
  return {
    enabled: status.enabled,
    outside: status.enabled && !!status.outside,
    poolSize: String(settings.poolSize),
    maxClients: String(settings.maxClients),
    transactionPort: String(settings.transactionPort),
    sessionPort: String(settings.sessionPort),
    allowedText: settings.allowed.join('\n'),
  }
}

/** One address per line; commas and spaces separate too. */
export function parseAllowed(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;]+/)
        .map((entry) => entry.trim())
        .filter(Boolean)
    ),
  ]
}

const number = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN)

export function settingsFromForm(form: PoolerForm): Partial<PoolerSettings> {
  return {
    poolSize: number(form.poolSize),
    maxClients: number(form.maxClients),
    outside: form.enabled && form.outside,
    transactionPort: number(form.transactionPort),
    sessionPort: number(form.sessionPort),
    allowed: parseAllowed(form.allowedText),
  }
}

/** The password is never put in: the page has no need to know it. */
export function connectionString(host: string, port: number, database: string, ssl = false) {
  return `postgresql://postgres:[YOUR-PASSWORD]@${host}:${port}/${database}${ssl ? '?sslmode=require' : ''}`
}
