// Alerts: telling people that a problem began, and that it is over.
//
// Two ways out: a webhook (any address that takes a JSON POST, Slack and Discord included)
// and email through the server's mail service. Neither may be set up. Then nothing can be
// sent, and the Issues page says so instead of pretending.

import nodemailer from 'nodemailer'

import { listRowsOwingAlerts, markAlert, type IssueRow } from './issues'
import { LogDrainInputError, parseHeaders } from './log-drains'
import { runWithDefaultStack } from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'
import { databaseMark, readSecret, storeSecret } from './server-keys'

function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export class AlertInputError extends Error {}

type SettingsRow = {
  webhook_url: string | null
  webhook_headers: Record<string, string>
  email_to: string | null
}

/** What the dashboard gets. Header values can be keys, so only their names leave the server. */
export type AlertSettings = {
  webhookUrl: string | null
  webhookHeaderNames: string[]
  emailTo: string | null
  /** Whether this server has a mail service to send with */
  emailAvailable: boolean
  emailFrom: string | null
  /** Why no alert can be sent, or null when at least one way works */
  cannotSend: string | null
}

const MAX_TRIES = 5
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/

// The database the table was prepared in, see `databaseMark`
let readyFor: string | null = null

async function ensureTable() {
  const mark = databaseMark()
  if (readyFor === mark) return
  const { error } = await executeQuery({
    query: `
      CREATE TABLE IF NOT EXISTS _socket_metadata.alert_settings (
        id text PRIMARY KEY DEFAULT 'main' CHECK (id = 'main'),
        -- Where alerts go and with which keys, sealed
        target text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      REVOKE ALL ON _socket_metadata.alert_settings FROM PUBLIC, anon, authenticated;`,
  })
  if (error) throw error
  readyFor = mark
}

export function resetAlertsForTests() {
  readyFor = null
}

export const mailHost = () => (process.env.SMTP_HOST || '').trim()
export const mailFrom = () => (process.env.SMTP_ADMIN_EMAIL || '').trim()
export const emailAvailable = () => !!mailHost() && EMAIL.test(mailFrom())

export const NO_MAIL_SERVICE =
  'This server has no mail service set up. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and SMTP_ADMIN_EMAIL in the .env file and run docker compose up -d.'

const TARGET_PURPOSE = 'alert-settings'

async function readRow(): Promise<SettingsRow> {
  await ensureTable()
  const { data, error } = await executeQuery<{ target: string | null }>({
    query: `SELECT target FROM _socket_metadata.alert_settings WHERE id = 'main'`,
  })
  if (error) throw error
  const target = data?.[0]?.target ? readSecret(data[0].target, TARGET_PURPOSE) : undefined
  return target ? JSON.parse(target) : { webhook_url: null, webhook_headers: {}, email_to: null }
}

function whyNothingCanBeSent(row: SettingsRow): string | null {
  if (row.webhook_url) return null
  if (row.email_to && emailAvailable()) return null
  if (row.email_to)
    return `No alert can be sent: there is no webhook address, and email does not work. ${NO_MAIL_SERVICE}`
  return 'No alert can be sent: neither a webhook address nor an email address is set. Problems are still listed here.'
}

function toPublic(row: SettingsRow): AlertSettings {
  return {
    webhookUrl: row.webhook_url,
    webhookHeaderNames: Object.keys(row.webhook_headers ?? {}),
    emailTo: row.email_to,
    emailAvailable: emailAvailable(),
    emailFrom: emailAvailable() ? mailFrom() : null,
    cannotSend: whyNothingCanBeSent(row),
  }
}

export async function getAlertSettings(): Promise<AlertSettings> {
  return toPublic(await readRow())
}

export type AlertSettingsInput = {
  webhookUrl?: unknown
  /** Left out: the stored headers stay. Given, also empty: they are replaced. */
  webhookHeaders?: unknown
  emailTo?: unknown
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

export function validateAlertSettings(input: AlertSettingsInput) {
  let webhookUrl: string | null = null
  if (text(input.webhookUrl)) {
    let url: URL
    try {
      url = new URL(text(input.webhookUrl))
    } catch {
      throw new AlertInputError('The webhook address is not a web address')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new AlertInputError('The webhook address must start with https:// or http://')
    }
    if (url.username || url.password) {
      throw new AlertInputError('Put a key in a header, not in the address')
    }
    if (url.href.length > 2000) throw new AlertInputError('The webhook address is too long')
    webhookUrl = url.href
  }

  let webhookHeaders: Record<string, string> | undefined
  if (input.webhookHeaders !== undefined) {
    try {
      webhookHeaders = parseHeaders(input.webhookHeaders)
    } catch (error) {
      if (error instanceof LogDrainInputError) throw new AlertInputError(error.message)
      throw error
    }
  }

  const emails = text(input.emailTo)
    .split(/[,;\s]+/)
    .filter(Boolean)
  if (emails.length > 10) throw new AlertInputError('At most 10 email addresses')
  for (const email of emails) {
    if (!EMAIL.test(email) || email.length > 254) {
      throw new AlertInputError(`"${email}" is not an email address`)
    }
  }
  return { webhookUrl, webhookHeaders, emailTo: emails.length ? emails.join(', ') : null }
}

export async function saveAlertSettings(input: AlertSettingsInput): Promise<AlertSettings> {
  const settings = validateAlertSettings(input)
  const before = await readRow()
  // Without an address the headers have nothing to belong to
  const headers = settings.webhookUrl
    ? (settings.webhookHeaders ?? before.webhook_headers ?? {})
    : {}
  const row: SettingsRow = {
    webhook_url: settings.webhookUrl,
    webhook_headers: headers,
    email_to: settings.emailTo,
  }
  const { error } = await executeQuery({
    query: `
      INSERT INTO _socket_metadata.alert_settings (id, target) VALUES ('main', $1)
      ON CONFLICT (id) DO UPDATE SET target = EXCLUDED.target, updated_at = now()`,
    parameters: [storeSecret(JSON.stringify(row), TARGET_PURPOSE)],
  })
  if (error) throw error
  // Problems that are open get their alert through the new way
  await executeQuery({
    query: `UPDATE _socket_metadata.issues SET alert_tries = 0 WHERE ended_at IS NULL OR end_alert IS NULL`,
  }).catch(() => {})
  return toPublic(row)
}

// ---------------------------------------------------------------------------
// What is sent
// ---------------------------------------------------------------------------

export type AlertEvent = 'opened' | 'ended' | 'test'

export type AlertIssue = Pick<
  IssueRow,
  | 'id'
  | 'key'
  | 'check_name'
  | 'severity'
  | 'title'
  | 'detail'
  | 'project_ref'
  | 'opened_at'
  | 'ended_at'
>

const serverName = () => {
  const address = process.env.SOCKET_SITE_URL || process.env.SUPABASE_PUBLIC_URL || ''
  try {
    return new URL(address).host
  } catch {
    return 'Socket'
  }
}

const SEVERITY_WORDS = { critical: 'Critical', warning: 'Warning', info: 'Note' } as const

/** One sentence that reads well in a chat channel and as an email subject. */
export function alertLine(event: AlertEvent, issue: AlertIssue) {
  if (event === 'test')
    return `Test alert from Socket on ${serverName()}. Alerts will arrive like this.`
  if (event === 'ended') return `Over: ${issue.title} (${serverName()})`
  return `${SEVERITY_WORDS[issue.severity]}: ${issue.title} (${serverName()})`
}

export function webhookBody(event: AlertEvent, issue: AlertIssue) {
  const line = alertLine(event, issue)
  const withDetail = event === 'opened' && issue.detail ? `${line}\n${issue.detail}` : line
  return {
    // Slack reads "text", Discord reads "content"; other tools read the fields below
    text: withDetail,
    content: withDetail.slice(0, 1900),
    source: 'socket',
    server: serverName(),
    event,
    issue: {
      id: issue.id,
      check: issue.check_name,
      severity: issue.severity,
      title: issue.title,
      detail: issue.detail,
      project: issue.project_ref,
      opened_at: issue.opened_at,
      ended_at: issue.ended_at,
    },
  }
}

async function sendWebhook(row: SettingsRow, event: AlertEvent, issue: AlertIssue) {
  let response: Response
  try {
    response = await fetch(row.webhook_url!, {
      method: 'POST',
      headers: { ...row.webhook_headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(webhookBody(event, issue)),
      // An address that sends Socket somewhere else would get the keys in the headers there
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } })?.cause
    throw new Error(
      `The webhook could not be reached: ${cause?.code ?? cause?.message ?? (error as Error).message}`
    )
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      `The webhook answered ${response.status} and points to another address. Enter the final address.`
    )
  }
  if (!response.ok) throw new Error(`The webhook answered ${response.status}`)
}

async function sendEmail(row: SettingsRow, event: AlertEvent, issue: AlertIssue) {
  const port = Number(process.env.SMTP_PORT) || 587
  const user = process.env.SMTP_USER || ''
  const transport = nodemailer.createTransport({
    host: mailHost(),
    port,
    secure: port === 465,
    auth: user ? { user, pass: process.env.SMTP_PASS || '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 20_000,
  })
  const lines = [alertLine(event, issue)]
  if (event !== 'test') {
    if (issue.detail) lines.push('', issue.detail)
    if (issue.project_ref) lines.push('', `Project: ${issue.project_ref}`)
    lines.push('', `Began: ${new Date(issue.opened_at).toUTCString()}`)
    if (issue.ended_at) lines.push(`Ended: ${new Date(issue.ended_at).toUTCString()}`)
    lines.push(
      '',
      'The Issues list in the dashboard (Observability > Issues) shows everything that is open.'
    )
  }
  try {
    await transport.sendMail({
      from: { name: process.env.SMTP_SENDER_NAME || 'Socket', address: mailFrom() },
      to: row.email_to!,
      subject: alertLine(event, issue).slice(0, 200),
      text: lines.join('\n'),
    })
  } catch (error) {
    throw new Error(`The email could not be sent: ${(error as Error).message}`)
  } finally {
    transport.close()
  }
}

/**
 * Sends through every way that is set up. Returns 'sent' when at least one got through
 * (with a note on the one that failed), otherwise what went wrong. null: nothing is set up.
 */
export async function deliver(row: SettingsRow, event: AlertEvent, issue: AlertIssue) {
  const ways: Promise<void>[] = []
  if (row.webhook_url) ways.push(sendWebhook(row, event, issue))
  if (row.email_to && emailAvailable()) ways.push(sendEmail(row, event, issue))
  if (ways.length === 0) return null
  const results = await Promise.allSettled(ways)
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => (result.reason as Error).message)
  return { delivered: failures.length < results.length, failures }
}

const TEST_ISSUE: AlertIssue = {
  id: 'test',
  key: 'test',
  check_name: 'services',
  severity: 'info',
  title: 'Test alert',
  detail: '',
  project_ref: null,
  opened_at: new Date(0).toISOString(),
  ended_at: null,
}

/** Sends a test through the saved settings. Says per way whether it worked. */
export async function sendTestAlert() {
  const row = await readRow()
  const result = await deliver(row, 'test', { ...TEST_ISSUE, opened_at: new Date().toISOString() })
  if (!result)
    return { delivered: false, failures: [whyNothingCanBeSent(row) ?? 'Nothing is set up'] }
  return result
}

/** Tells about problems that began or ended and were not told about yet. */
export async function sendPendingAlerts() {
  const row = await readRow()
  if (whyNothingCanBeSent(row)) return { sent: 0 }
  let sent = 0
  for (const issue of await listRowsOwingAlerts(MAX_TRIES)) {
    const which = issue.ended_at ? 'end' : 'open'
    const result = await deliver(row, which === 'end' ? 'ended' : 'opened', issue)
    if (!result) break
    await markAlert(issue.id, which, result.delivered ? 'sent' : result.failures.join(' '))
    if (result.delivered) sent++
  }
  return { sent }
}
