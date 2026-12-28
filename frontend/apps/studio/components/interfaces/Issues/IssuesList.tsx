import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import dayjs from 'dayjs'
import { ArrowUpRight, CircleCheck } from 'lucide-react'
import Link from 'next/link'
import { useEffect, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Button, cn, Input_Shadcn_, Label_Shadcn_, TextArea_Shadcn_ } from 'ui'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import {
  alertNote,
  issueHref,
  issuesUrl,
  lasted,
  SEVERITY_LABELS,
  splitIssues,
  type AlertSettings,
  type Issue,
  type IssuesAnswer,
  type Severity,
} from './Issues.utils'
import { fetchLogs, sendJson } from '@/components/interfaces/Logs/Logs.utils'
import AlertError from '@/components/ui/AlertError'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { IS_PHP_EDITION } from '@/lib/edition'

const DOTS: Record<Severity, string> = {
  critical: 'bg-destructive',
  warning: 'bg-warning',
  info: 'bg-foreground-muted',
}

const IssueCard = ({
  issue,
  projectRef,
  org,
}: {
  issue: Issue
  projectRef: string
  org?: string
}) => {
  const href = issueHref(issue.link, issue.projectRef ?? projectRef, org)
  const note = alertNote(issue)
  return (
    <li className="flex flex-col gap-2 rounded-3xl border border-default bg-surface-100 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-xs text-foreground-light">
            <span
              className={cn(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                issue.endedAt ? 'bg-foreground-muted' : DOTS[issue.severity]
              )}
            />
            {issue.endedAt ? 'Over' : SEVERITY_LABELS[issue.severity]}
            {issue.projectRef && <span className="font-mono">project {issue.projectRef}</span>}
          </p>
          <p className="mt-1 text-sm font-medium text-foreground">{issue.title}</p>
        </div>
        {href && !issue.endedAt && (
          <Button asChild type="default" size="tiny" iconRight={<ArrowUpRight />}>
            <Link href={href}>Look into it</Link>
          </Button>
        )}
      </div>
      {issue.detail && !issue.endedAt && (
        <p className="max-w-3xl break-words text-sm text-foreground-light">{issue.detail}</p>
      )}
      <p className="text-xs text-foreground-lighter">
        {issue.endedAt
          ? `Began ${dayjs(issue.openedAt).format('D MMM, HH:mm')}, ended ${dayjs(issue.endedAt).format('D MMM, HH:mm')}, lasted ${lasted(issue.openedAt, issue.endedAt)}`
          : `Since ${dayjs(issue.openedAt).format('D MMM, HH:mm')} (${lasted(issue.openedAt, null)})`}
        {note && ` · ${note}`}
      </p>
    </li>
  )
}

const AlertsCard = ({ alerts, onSaved }: { alerts: AlertSettings; onSaved: () => void }) => {
  const [webhookUrl, setWebhookUrl] = useState(alerts.webhookUrl ?? '')
  const [emailTo, setEmailTo] = useState(alerts.emailTo ?? '')
  const [headers, setHeaders] = useState('')
  const [isEditingHeaders, setIsEditingHeaders] = useState(false)
  const [isTesting, setIsTesting] = useState(false)

  useEffect(() => {
    setWebhookUrl(alerts.webhookUrl ?? '')
    setEmailTo(alerts.emailTo ?? '')
  }, [alerts.webhookUrl, alerts.emailTo])

  const isChanged =
    webhookUrl.trim() !== (alerts.webhookUrl ?? '') ||
    emailTo.trim() !== (alerts.emailTo ?? '') ||
    isEditingHeaders

  const save = useMutation({
    mutationFn: () =>
      sendJson<AlertSettings>('/api/platform/issues/alerts', 'PUT', {
        webhookUrl,
        emailTo,
        // Left out, the stored headers stay as they are
        ...(isEditingHeaders ? { webhookHeaders: headers } : {}),
      }),
    onSuccess: () => {
      toast.success('Saved')
      setHeaders('')
      setIsEditingHeaders(false)
      onSaved()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const sendTest = async () => {
    setIsTesting(true)
    try {
      const answer = await sendJson<{ delivered: boolean; failures: string[] }>(
        '/api/platform/issues/alerts/test',
        'POST'
      )
      if (answer.delivered && answer.failures.length === 0) toast.success('The test alert was sent')
      else if (answer.delivered)
        toast.warning(`Sent, but not every way worked. ${answer.failures.join(' ')}`)
      else toast.error(answer.failures.join(' ') || 'The test alert was not sent')
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setIsTesting(false)
    }
  }

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    save.mutate()
  }

  return (
    <form
      onSubmit={onSubmit}
      className="flex flex-col gap-4 rounded-3xl border border-default bg-surface-100 p-5"
    >
      <div>
        <h2 className="text-base text-foreground">Alerts</h2>
        <p className="mt-1 max-w-3xl text-sm text-foreground-light">
          One message when a problem begins and one when it is over, for the whole server.
        </p>
      </div>

      {alerts.cannotSend && (
        <p className="rounded-2xl border border-warning-400 bg-warning-200 px-3 py-2 text-sm text-foreground">
          {alerts.cannotSend}
        </p>
      )}

      <div className="flex flex-col gap-1.5">
        <Label_Shadcn_ htmlFor="alerts-webhook">Webhook address</Label_Shadcn_>
        <Input_Shadcn_
          id="alerts-webhook"
          type="url"
          value={webhookUrl}
          onChange={(event) => setWebhookUrl(event.target.value)}
          placeholder="https://hooks.slack.com/services/..."
          className="font-mono"
        />
        <p className="text-xs text-foreground-lighter">
          Works with Slack and Discord webhooks as they are, and with any address that takes a JSON
          POST. Needs no mail service.
          {alerts.webhookHeaderNames.length > 0 &&
            !isEditingHeaders &&
            ` Headers set: ${alerts.webhookHeaderNames.join(', ')}.`}{' '}
          {!isEditingHeaders && (
            <button
              type="button"
              className="underline hover:text-foreground"
              onClick={() => setIsEditingHeaders(true)}
            >
              {alerts.webhookHeaderNames.length > 0 ? 'Replace the headers' : 'Add headers'}
            </button>
          )}
        </p>
      </div>

      {isEditingHeaders && (
        <div className="flex flex-col gap-1.5">
          <Label_Shadcn_ htmlFor="alerts-headers">Headers for the webhook</Label_Shadcn_>
          <TextArea_Shadcn_
            id="alerts-headers"
            rows={2}
            value={headers}
            onChange={(event) => setHeaders(event.target.value)}
            placeholder="Authorization: Bearer your-key"
            className="font-mono text-xs"
            spellCheck={false}
          />
          <p className="text-xs text-foreground-lighter">
            One per line. They replace the ones that are set; leave empty to remove them. The values
            are kept on this server and are not shown again.
          </p>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <Label_Shadcn_ htmlFor="alerts-email">Email addresses</Label_Shadcn_>
        <Input_Shadcn_
          id="alerts-email"
          value={emailTo}
          onChange={(event) => setEmailTo(event.target.value)}
          placeholder="you@example.com, team@example.com"
        />
        <p className="text-xs text-foreground-lighter">
          {alerts.emailAvailable
            ? `Sent from ${alerts.emailFrom} through this server's mail service.`
            : 'This server has no mail service set up (SMTP_HOST in the .env file is empty), so email cannot be sent yet. A webhook works without one.'}
        </p>
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="default"
          htmlType="button"
          loading={isTesting}
          disabled={isChanged || !!alerts.cannotSend}
          onClick={sendTest}
        >
          Send a test alert
        </Button>
        <Button type="primary" htmlType="submit" loading={save.isPending} disabled={!isChanged}>
          Save
        </Button>
      </div>
    </form>
  )
}

export const IssuesList = () => {
  const { ref } = useParams()
  const projectRef = ref ?? 'default'
  const queryClient = useQueryClient()
  const { data: organization } = useSelectedOrganizationQuery()

  const queryKey = ['projects', projectRef, 'socket-issues']
  const answer = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchLogs<IssuesAnswer>(issuesUrl(projectRef), signal),
    enabled: !!ref,
    refetchInterval: 30000,
  })

  const { open, ended } = splitIssues(answer.data?.issues ?? [])
  const status = answer.data?.status
  const notRun = status?.checks.filter((check) => !check.ran) ?? []

  return (
    <div className="flex flex-col gap-5 px-5 py-6 mx-auto w-full max-w-4xl">
      <div>
        <h1 className="text-2xl">Issues</h1>
        <p className="text-sm text-foreground-light mt-1 max-w-2xl">
          {IS_PHP_EDITION
            ? 'Every minute Socket checks its scheduled work, the room on the disk, the database, the backups, the certificate and the errors in the logs.'
            : 'Every minute Socket checks its services, disk, memory, database, backups, certificates, updates and the errors in the logs.'}{' '}
          What is wrong is listed here until it is over.
        </p>
      </div>

      {answer.isError ? (
        <AlertError error={answer.error} subject="Failed to retrieve the issues" />
      ) : answer.isPending || !status ? (
        <GenericSkeletonLoader />
      ) : (
        <>
          {!status.on ? (
            <div className="rounded-3xl border border-default bg-surface-100 px-6 py-10 text-center">
              <p className="text-sm font-medium text-foreground">The checks are turned off</p>
              <p className="mt-1 text-sm text-foreground-light">
                SOCKET_HEALTH_CHECKS is set to off in the server's .env file. Nothing is checked and
                no alert is sent.
              </p>
            </div>
          ) : open.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-3xl border border-default bg-surface-100 px-6 py-12 text-center">
              <CircleCheck size={20} className="text-brand-600" />
              <p className="text-sm font-medium text-foreground">
                {status.lastRunAt ? 'No open issues' : 'The first check has not run yet'}
              </p>
              <p className="max-w-md text-sm text-foreground-light">
                {status.lastRunAt
                  ? `Last checked ${dayjs(status.lastRunAt).format('HH:mm:ss')}.`
                  : IS_PHP_EDITION
                    ? 'It runs with the cron entry of your hosting account.'
                    : 'It runs within a minute of the dashboard starting.'}
              </p>
            </div>
          ) : (
            <ul className="flex flex-col gap-3">
              {open.map((issue) => (
                <IssueCard
                  key={issue.id}
                  issue={issue}
                  projectRef={projectRef}
                  org={organization?.slug}
                />
              ))}
            </ul>
          )}

          {status.on && status.lastRunAt && notRun.length > 0 && (
            <div className="rounded-3xl border border-default bg-surface-100 p-5">
              <p className="text-sm font-medium text-foreground">Not checked</p>
              <ul className="mt-2 flex flex-col gap-1 text-sm text-foreground-light">
                {notRun.map((check) => (
                  <li key={check.check}>
                    <span className="text-foreground">{check.label}:</span>{' '}
                    {check.note ?? 'This check could not run.'}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <AlertsCard
            alerts={answer.data.alerts}
            onSaved={() => queryClient.invalidateQueries({ queryKey })}
          />

          {ended.length > 0 && (
            <div className="flex flex-col gap-3">
              <h2 className="text-base text-foreground">Over in the last 7 days</h2>
              <ul className="flex flex-col gap-3">
                {ended.map((issue) => (
                  <IssueCard
                    key={issue.id}
                    issue={issue}
                    projectRef={projectRef}
                    org={organization?.slug}
                  />
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  )
}
