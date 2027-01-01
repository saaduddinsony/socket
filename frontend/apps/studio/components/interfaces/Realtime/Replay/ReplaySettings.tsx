import type { ReactNode } from 'react'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  Switch,
} from 'ui'

import { useReplayChange } from './useReplay'
import {
  REPLAY_DEFAULT_LIMIT,
  REPLAY_KEEP_SECONDS,
  REPLAY_MAX_LIMIT,
  REPLAY_WINDOWS,
  setStoringSql,
  setWindowSql,
  windowLabel,
  type ReplayState,
} from '@/lib/realtime/replay'

const Row = ({
  title,
  description,
  children,
}: {
  title: string
  description: ReactNode
  children: ReactNode
}) => (
  <div className="flex flex-col gap-3 px-6 py-5 sm:flex-row sm:items-center sm:justify-between sm:gap-8">
    <div className="min-w-0 space-y-1">
      <p className="text-sm text-foreground">{title}</p>
      <p className="max-w-xl text-sm text-foreground-light">{description}</p>
    </div>
    <div className="shrink-0">{children}</div>
  </div>
)

export const ReplaySettings = ({ state }: { state: ReplayState }) => {
  const change = useReplayChange()
  const seconds = state.windowSeconds ?? REPLAY_KEEP_SECONDS
  // A window set by hand in SQL may be none of the ones offered here
  const windows = REPLAY_WINDOWS.some((item) => item.seconds === seconds)
    ? REPLAY_WINDOWS
    : [{ seconds, label: windowLabel(seconds) }, ...REPLAY_WINDOWS]

  return (
    <Card>
      <CardHeader>
        <CardTitle>Settings</CardTitle>
        <CardDescription>They apply to this project and take effect right away.</CardDescription>
      </CardHeader>
      <CardContent className="divide-y divide-border p-0">
        <Row
          title="Store messages sent by apps"
          description={
            state.storingOff
              ? 'Off: messages are still delivered, but none sent by an app is kept. Messages sent from the database are always kept.'
              : 'An app keeps a message for replay by sending it with persist, where an access rule below allows it. Messages sent from the database are always kept.'
          }
        >
          <Switch
            aria-label="Store messages sent by apps"
            checked={!state.storingOff}
            disabled={change.isPending}
            onCheckedChange={(on) =>
              change.mutate({
                sql: setStoringSql(on),
                done: on ? 'Apps can store messages again' : 'Apps can no longer store messages',
              })
            }
          />
        </Row>
        <Row
          title="Replay window"
          description="How long a stored message can be replayed. A shorter window also applies to the messages already stored. Realtime deletes every message after 72 hours, so that is the longest."
        >
          <Select_Shadcn_
            value={String(seconds)}
            disabled={change.isPending}
            onValueChange={(value) => {
              const next = Number(value)
              if (next === seconds) return
              change.mutate({
                sql: setWindowSql(next >= REPLAY_KEEP_SECONDS ? null : next),
                done: `Messages can be replayed for ${windowLabel(next)}`,
              })
            }}
          >
            <SelectTrigger_Shadcn_ className="w-40" aria-label="Replay window">
              <SelectValue_Shadcn_ />
            </SelectTrigger_Shadcn_>
            <SelectContent_Shadcn_>
              {windows.map((item) => (
                <SelectItem_Shadcn_ key={item.seconds} value={String(item.seconds)}>
                  {item.label}
                </SelectItem_Shadcn_>
              ))}
            </SelectContent_Shadcn_>
          </Select_Shadcn_>
        </Row>
        <Row
          title="Messages per join"
          description={`A client gets the most recent ${REPLAY_DEFAULT_LIMIT} when it joins, or up to ${REPLAY_MAX_LIMIT} when it asks for them with limit. This is set by the Realtime service.`}
        >
          <span className="font-mono text-sm text-foreground-light">
            {REPLAY_DEFAULT_LIMIT} to {REPLAY_MAX_LIMIT}
          </span>
        </Row>
      </CardContent>
    </Card>
  )
}
