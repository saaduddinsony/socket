import dayjs from 'dayjs'
import Link from 'next/link'
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from 'ui'
import { CodeBlock } from 'ui-patterns/CodeBlock'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { ReplayAccess } from './ReplayAccess'
import { ReplayMessages } from './ReplayMessages'
import { ReplaySettings } from './ReplaySettings'
import { useReplayState, useReplayTotals } from './useReplay'
import AlertError from '@/components/ui/AlertError'
import { useProjectApiUrl } from '@/data/config/project-endpoint-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { formatBytes, replaySnippet, windowLabel } from '@/lib/realtime/replay'

const Figure = ({ label, value, hint }: { label: string; value: string; hint?: string }) => (
  <div className="space-y-1 px-6 py-5">
    <p className="text-xs text-foreground-light">{label}</p>
    <p className="text-2xl tabular-nums text-foreground">{value}</p>
    {hint && <p className="text-xs text-foreground-lighter">{hint}</p>}
  </div>
)

const Totals = ({ windowSeconds }: { windowSeconds: number | null }) => {
  const { data, isPending, isError, error } = useReplayTotals(true)
  if (isError)
    return <AlertError error={error} subject="The stored messages could not be counted" />
  const count = (value: number | undefined) => (isPending ? '…' : (value ?? 0).toLocaleString())
  return (
    <Card>
      <CardContent className="grid grid-cols-2 divide-border p-0 max-lg:[&>*:nth-child(-n+2)]:border-b max-lg:[&>*:nth-child(odd)]:border-r lg:grid-cols-4 lg:divide-x">
        <Figure
          label="Can be replayed now"
          value={count(data?.replayable)}
          hint={`Messages newer than ${windowLabel(windowSeconds)}`}
        />
        <Figure
          label="Stored"
          value={count(data?.stored)}
          hint={
            data?.oldest ? `Oldest from ${dayjs(data.oldest).fromNow()}` : 'Deleted after 72 hours'
          }
        />
        <Figure label="Channels" value={count(data?.topics)} hint="With stored messages" />
        <Figure
          label="Space used"
          value={isPending ? '…' : formatBytes(data?.bytes ?? 0)}
          hint="In this project's database"
        />
      </CardContent>
    </Card>
  )
}

export const Replay = () => {
  const { data: project } = useSelectedProjectQuery()
  const ref = project?.ref ?? 'default'
  const { data: state, isPending, isError, error } = useReplayState()
  const { data: apiUrl } = useProjectApiUrl({ projectRef: project?.ref })

  if (isPending) return <GenericSkeletonLoader />
  if (isError) return <AlertError error={error} subject="Replay could not be checked" />

  if (!state.ready) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Realtime has not set up this project yet</CardTitle>
          <CardDescription className="max-w-2xl">
            Replay keeps its messages in a table that the Realtime service creates in this
            project&apos;s database the first time something connects to it. That has not happened
            here, so there is nothing to show or set. Join any channel from the Inspector or from
            your app, then come back.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild type="primary">
            <Link href={`/project/${ref}/realtime/inspector`}>Open the Inspector</Link>
          </Button>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <Totals windowSeconds={state.windowSeconds} />
      <ReplaySettings state={state} />
      <ReplayAccess projectRef={ref} />
      <ReplayMessages />
      <Card>
        <CardHeader>
          <CardTitle>Use it in your app</CardTitle>
          <CardDescription>
            Send with persist to store a message, and join with replay to get the ones a client
            missed. Messages sent from the database with realtime.send or realtime.broadcast_changes
            are stored without persist.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CodeBlock
            language="js"
            hideLineNumbers
            value={replaySnippet(apiUrl ?? 'https://<your project address>')}
            className="max-h-96"
          />
        </CardContent>
      </Card>
    </div>
  )
}
