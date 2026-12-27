import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent, Switch } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'

import { useCodeRunnerMutation, useCodeRunnerQuery } from '@/data/projects/code-runner-query'
import type { CodeRunnerStatus } from '@/lib/api/self-hosted/code-runner'

export function codeRunnerText(status: CodeRunnerStatus): string {
  switch (status.state) {
    case 'running':
      return 'Running'
    case 'starting':
      return 'Starting'
    case 'stopped':
      return 'Stopped'
    case 'unhealthy':
      return 'Not answering'
    default:
      return status.available ? 'Off' : 'Not available'
  }
}

/** While it waits. A run takes the memory in the limits on top, for as long as it lasts. */
const IDLE_MB = 35

/**
 * Self-hosted: whether agents of this project may run programs. Unlike the other services it
 * is a decision about safety, so it says what it means before it is switched on.
 */
export const CodeRunnerCard = ({ projectRef }: { projectRef?: string }) => {
  const { data, error } = useCodeRunnerQuery(projectRef)
  const { mutate, isPending } = useCodeRunnerMutation(projectRef)
  const [asking, setAsking] = useState(false)

  if (error) {
    return (
      <p className="mt-4 text-sm text-warning">
        The code runner could not be read: {error.message}
      </p>
    )
  }
  if (!data) return null

  const change = (enabled: boolean) =>
    mutate(enabled, {
      onSuccess: () =>
        toast.success(
          enabled ? 'The code runner is starting' : 'Agents of this project can no longer run programs'
        ),
      onError: (failure) => toast.error(failure.message),
    })
  const busy = isPending || data.state === 'starting'
  const limits = data.limits

  return (
    <>
      <Card className="mt-4">
        <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-foreground">Code runner</p>
              <Badge variant={data.state === 'unhealthy' ? 'warning' : 'default'}>
                {codeRunnerText(data)}
              </Badge>
            </div>
            <p className="text-sm text-foreground-light">
              Lets agents write and run short Python or JavaScript programs, in a closed sandbox
              without a network.
            </p>
            <p className="text-xs text-foreground-lighter">
              {!data.available && data.reason
                ? data.reason
                : limits
                  ? `About ${IDLE_MB} MB of memory while it waits, and up to ${limits.memoryMb} MB more during a run`
                  : null}
            </p>
            {data.step && <p className="text-xs text-foreground-light">{data.step}</p>}
            {data.error && (
              <p className="text-xs text-warning">It did not start: {data.error}</p>
            )}
            {data.enabled && data.aiOutdated && (
              <p className="text-xs text-warning">
                The AI service of this project is from before the code runner and can&apos;t reach
                it yet. Update the services of this project first.
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {busy && <Loader2 className="animate-spin" size={16} strokeWidth={1.5} />}
            {data.state === 'stopped' || data.state === 'unhealthy' ? (
              <Button type="default" disabled={busy} onClick={() => change(true)}>
                Start again
              </Button>
            ) : null}
            <Switch
              size="large"
              aria-label="Code runner for this project"
              checked={data.enabled}
              disabled={busy || (!data.available && !data.enabled)}
              onCheckedChange={(enabled) => (enabled ? setAsking(true) : change(false))}
            />
          </div>
        </CardContent>
      </Card>

      <ConfirmationModal
        visible={asking}
        title="Let agents run programs?"
        confirmLabel="Switch on"
        onCancel={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false)
          change(true)
        }}
      >
        <div className="flex flex-col gap-3 text-sm text-foreground-light">
          <p>
            Only agents that you give the <code>code_execute</code> tool can use it, and they ask a
            person before every run unless you change that.
          </p>
          <p>
            A program has no network, no keys and no access to your database. It gets the files the
            agent gives it, and {limits ? `${limits.seconds} seconds` : 'a short time'}.
          </p>
          <p>
            No sandbox is perfect. A program that broke out of this one could reach the whole
            server, so leave it off where you run projects of people who don&apos;t know each
            other, and keep Socket up to date.
          </p>
          <p>It is about 100 MB to download, the first time it is switched on.</p>
        </div>
      </ConfirmationModal>
    </>
  )
}
