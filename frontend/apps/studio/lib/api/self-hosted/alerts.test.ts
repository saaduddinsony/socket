import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const executeQuery = vi.fn()
vi.mock('./query', () => ({ executeQuery: (options: unknown) => executeQuery(options) }))
vi.mock('./project-stack', () => ({ runWithDefaultStack: (run: () => unknown) => run() }))

const sendMail = vi.fn()
const createTransport = vi.fn((_options: unknown) => ({ sendMail, close: vi.fn() }))
vi.mock('nodemailer', () => ({
  default: { createTransport: (options: unknown) => createTransport(options) },
}))

const listRowsOwingAlerts = vi.fn()
const markAlert = vi.fn()
vi.mock('./issues', () => ({
  listRowsOwingAlerts: (...args: unknown[]) => listRowsOwingAlerts(...args),
  markAlert: (...args: unknown[]) => markAlert(...args),
}))

const issue = {
  id: 'i1',
  key: 'disk:full',
  check_name: 'disk' as const,
  severity: 'critical' as const,
  title: 'The disk is 96% full',
  detail: '4.0 GB of 100.0 GB are free.',
  project_ref: null,
  opened_at: '2026-12-27T10:00:00.000Z',
  ended_at: null as string | null,
}

const settings = (row: Record<string, unknown>) =>
  executeQuery.mockImplementation(async ({ query }: { query: string }) => ({
    data: /SELECT target/.test(query)
      ? [
          {
            target: JSON.stringify({
              webhook_url: null,
              webhook_headers: {},
              email_to: null,
              ...row,
            }),
          },
        ]
      : [],
    error: null,
  }))

describe('alerts', () => {
  beforeEach(() => {
    vi.resetModules()
    for (const mock of [executeQuery, sendMail, createTransport, listRowsOwingAlerts, markAlert]) {
      mock.mockReset()
    }
    createTransport.mockImplementation(() => ({ sendMail, close: vi.fn() }))
    vi.stubEnv('SUPABASE_PUBLIC_URL', 'https://api.example.com')
    vi.stubEnv('SMTP_HOST', '')
    vi.stubEnv('SMTP_ADMIN_EMAIL', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('checks the settings before they are kept', async () => {
    const { validateAlertSettings } = await import('./alerts')
    expect(
      validateAlertSettings({
        webhookUrl: ' https://hooks.example.com/x ',
        emailTo: 'a@example.com; b@example.com',
      })
    ).toEqual({
      webhookUrl: 'https://hooks.example.com/x',
      webhookHeaders: undefined,
      emailTo: 'a@example.com, b@example.com',
    })
    expect(validateAlertSettings({})).toEqual({
      webhookUrl: null,
      webhookHeaders: undefined,
      emailTo: null,
    })
    expect(() => validateAlertSettings({ webhookUrl: 'ftp://example.com' })).toThrow(/https/)
    expect(() => validateAlertSettings({ webhookUrl: 'https://u:p@example.com' })).toThrow(/header/)
    expect(() => validateAlertSettings({ emailTo: 'not-an-address' })).toThrow(
      /not an email address/
    )
    expect(() =>
      validateAlertSettings({ webhookUrl: 'https://x.example', webhookHeaders: 'Host: evil' })
    ).toThrow(/set by Socket/)
  })

  it('says plainly when no alert can be sent', async () => {
    settings({})
    const { getAlertSettings } = await import('./alerts')
    expect((await getAlertSettings()).cannotSend).toMatch(
      /neither a webhook address nor an email address/
    )

    settings({ email_to: 'me@example.com' })
    const withEmail = await getAlertSettings()
    expect(withEmail.emailAvailable).toBe(false)
    expect(withEmail.cannotSend).toMatch(/no mail service set up/)

    vi.stubEnv('SMTP_HOST', 'smtp.example.com')
    vi.stubEnv('SMTP_ADMIN_EMAIL', 'socket@example.com')
    expect((await getAlertSettings()).cannotSend).toBeNull()
  })

  it('shows the names of webhook headers and never their values', async () => {
    settings({
      webhook_url: 'https://hooks.example.com/x',
      webhook_headers: { Authorization: 'Bearer key-of-the-tool' },
    })
    const { getAlertSettings } = await import('./alerts')
    const answer = await getAlertSettings()
    expect(answer.webhookHeaderNames).toEqual(['Authorization'])
    expect(JSON.stringify(answer)).not.toContain('key-of-the-tool')
  })

  it('writes a webhook body that Slack, Discord and other tools can read', async () => {
    const { webhookBody } = await import('./alerts')
    const opened = webhookBody('opened', issue)
    expect(opened.text).toBe(
      'Critical: The disk is 96% full (api.example.com)\n4.0 GB of 100.0 GB are free.'
    )
    expect(opened.content).toBe(opened.text)
    expect(opened).toMatchObject({
      event: 'opened',
      source: 'socket',
      issue: { check: 'disk', severity: 'critical' },
    })
    expect(webhookBody('ended', { ...issue, ended_at: '2026-12-27T11:00:00Z' }).text).toBe(
      'Over: The disk is 96% full (api.example.com)'
    )
  })

  it('tells once when a problem begins and once when it ends', async () => {
    settings({ webhook_url: 'https://hooks.example.com/x', webhook_headers: { 'X-Key': 'k' } })
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    listRowsOwingAlerts.mockResolvedValue([
      issue,
      { ...issue, id: 'i2', ended_at: '2026-12-27T11:00:00Z' },
    ])

    const { sendPendingAlerts } = await import('./alerts')
    expect(await sendPendingAlerts()).toEqual({ sent: 2 })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://hooks.example.com/x')
    expect(request.redirect).toBe('manual')
    expect(request.headers).toMatchObject({ 'X-Key': 'k' })
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).event).toBe('ended')
    expect(markAlert.mock.calls).toEqual([
      ['i1', 'open', 'sent'],
      ['i2', 'end', 'sent'],
    ])
  })

  it('keeps what went wrong when the webhook refuses, to try again', async () => {
    settings({ webhook_url: 'https://hooks.example.com/x' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 403 })))
    listRowsOwingAlerts.mockResolvedValue([issue])
    const { sendPendingAlerts } = await import('./alerts')
    expect(await sendPendingAlerts()).toEqual({ sent: 0 })
    expect(markAlert).toHaveBeenCalledWith('i1', 'open', 'The webhook answered 403')
  })

  it('does not look for problems to tell about when nothing is set up', async () => {
    settings({})
    const { sendPendingAlerts } = await import('./alerts')
    expect(await sendPendingAlerts()).toEqual({ sent: 0 })
    expect(listRowsOwingAlerts).not.toHaveBeenCalled()
  })

  it('sends email through the mail service of the server', async () => {
    vi.stubEnv('SMTP_HOST', 'smtp.example.com')
    vi.stubEnv('SMTP_PORT', '465')
    vi.stubEnv('SMTP_USER', 'user')
    vi.stubEnv('SMTP_PASS', 'pass')
    vi.stubEnv('SMTP_ADMIN_EMAIL', 'socket@example.com')
    settings({ email_to: 'me@example.com' })
    sendMail.mockResolvedValue({})
    listRowsOwingAlerts.mockResolvedValue([issue])

    const { sendPendingAlerts } = await import('./alerts')
    expect(await sendPendingAlerts()).toEqual({ sent: 1 })
    expect(createTransport.mock.calls[0][0]).toMatchObject({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      auth: { user: 'user', pass: 'pass' },
    })
    expect(sendMail.mock.calls[0][0]).toMatchObject({
      to: 'me@example.com',
      subject: 'Critical: The disk is 96% full (api.example.com)',
      from: { address: 'socket@example.com' },
    })
  })

  it('counts an alert as sent when one of two ways got through, and says which did not', async () => {
    vi.stubEnv('SMTP_HOST', 'smtp.example.com')
    vi.stubEnv('SMTP_ADMIN_EMAIL', 'socket@example.com')
    settings({ webhook_url: 'https://hooks.example.com/x', email_to: 'me@example.com' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok')))
    sendMail.mockRejectedValue(new Error('connect ECONNREFUSED'))
    const { sendTestAlert } = await import('./alerts')
    expect(await sendTestAlert()).toEqual({
      delivered: true,
      failures: ['The email could not be sent: connect ECONNREFUSED'],
    })
  })
})
