import dayjs from 'dayjs'
import { ChevronRight, Send, Trash2 } from 'lucide-react'
import { useState } from 'react'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Input_Shadcn_,
  Label_Shadcn_,
  Textarea,
} from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { useReplayChange, useReplayMessages, useReplayTopics } from './useReplay'
import AlertError from '@/components/ui/AlertError'
import {
  clearTopicSql,
  deleteMessageSql,
  REPLAY_MAX_LIMIT,
  sendStoredMessageSql,
  type ReplayMessage,
} from '@/lib/realtime/replay'

const when = (iso: string | null) => (iso ? dayjs(iso).format('MMM D, HH:mm:ss') : '')
const ago = (iso: string | null) => (iso ? dayjs(iso).fromNow() : '')

const preview = (message: ReplayMessage) => {
  if (message.binaryBytes !== null) return `${message.binaryBytes} bytes, not JSON`
  return JSON.stringify(message.payload)
}

/** Reads the JSON a person typed. Returns the problem as text when it is not an object. */
export function readPayload(text: string): {
  payload?: object
  problem?: string
} {
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return {
        problem: 'The message must be a JSON object, such as {"text": "Hello"}',
      }
    }
    return { payload: value }
  } catch {
    return { problem: 'This is not valid JSON' }
  }
}

const SendDialog = ({
  open,
  topic,
  onClose,
}: {
  open: boolean
  topic?: string
  onClose: () => void
}) => {
  const change = useReplayChange()
  const [channel, setChannel] = useState(topic ?? 'room:1')
  const [event, setEvent] = useState('message')
  const [text, setText] = useState('{\n  "text": "Hello"\n}')
  const read = readPayload(text)
  const ready = channel.trim() !== '' && event.trim() !== '' && !read.problem

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>Send a stored message</DialogTitle>
          <DialogDescription>
            It is sent from the database to everyone on the private channel now, and kept for
            clients that join later.
          </DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label_Shadcn_ htmlFor="replay-send-channel">Channel</Label_Shadcn_>
              <Input_Shadcn_
                id="replay-send-channel"
                value={channel}
                onChange={(e) => setChannel(e.target.value)}
                className="font-mono"
              />
            </div>
            <div className="space-y-2">
              <Label_Shadcn_ htmlFor="replay-send-event">Event</Label_Shadcn_>
              <Input_Shadcn_
                id="replay-send-event"
                value={event}
                onChange={(e) => setEvent(e.target.value)}
                className="font-mono"
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label_Shadcn_ htmlFor="replay-send-payload">Message</Label_Shadcn_>
            <Textarea
              id="replay-send-payload"
              value={text}
              rows={5}
              onChange={(e) => setText(e.target.value)}
              className="font-mono text-xs"
            />
            {read.problem && <p className="text-xs text-destructive">{read.problem}</p>}
          </div>
        </DialogSection>
        <DialogFooter>
          <Button type="default" onClick={onClose} disabled={change.isPending}>
            Cancel
          </Button>
          <Button
            type="primary"
            icon={<Send size={14} />}
            disabled={!ready}
            loading={change.isPending}
            onClick={() =>
              change.mutate(
                {
                  sql: sendStoredMessageSql(channel.trim(), event.trim(), read.payload),
                  done: 'Message sent and stored',
                },
                { onSuccess: onClose }
              )
            }
          >
            Send
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const TopicDialog = ({ topic, onClose }: { topic?: string; onClose: () => void }) => {
  const { data, isPending, isError, error } = useReplayMessages(topic)
  const change = useReplayChange()
  const [clearing, setClearing] = useState(false)
  const messages = data ?? []

  return (
    <Dialog open={!!topic} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="xlarge">
        <DialogHeader>
          <DialogTitle className="font-mono">{topic}</DialogTitle>
          <DialogDescription>
            The most recent stored messages, newest first. Deleting one removes it for clients that
            join later.
          </DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <div className="max-h-[55vh] overflow-y-auto">
          {isPending && (
            <div className="p-6">
              <GenericSkeletonLoader />
            </div>
          )}
          {isError && (
            <div className="p-6">
              <AlertError error={error} subject="The messages could not be read" />
            </div>
          )}
          {!isPending && !isError && messages.length === 0 && (
            <p className="px-6 py-10 text-center text-sm text-foreground-light">
              No stored messages in this channel.
            </p>
          )}
          <ul className="divide-y divide-border">
            {messages.map((message) => (
              <li key={`${message.id}-${message.insertedAtRaw}`} className="flex gap-3 px-6 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-light">
                    <span className="tabular-nums" title={message.insertedAt}>
                      {when(message.insertedAt)}
                    </span>
                    <span className="font-mono text-foreground">{message.event ?? ''}</span>
                    {message.replayable ? (
                      <span>
                        {message.expiresAt
                          ? `replays until ${when(message.expiresAt)}`
                          : 'replays until deleted'}
                      </span>
                    ) : (
                      <Badge variant="warning">No longer replayed</Badge>
                    )}
                  </div>
                  <pre className="whitespace-pre-wrap break-all font-mono text-xs text-foreground">
                    {preview(message)}
                  </pre>
                </div>
                <Button
                  type="text"
                  className="shrink-0 px-1.5"
                  aria-label="Delete this message"
                  icon={<Trash2 size={14} />}
                  disabled={change.isPending}
                  onClick={() =>
                    change.mutate({
                      sql: deleteMessageSql(message),
                      done: 'Message deleted',
                    })
                  }
                />
              </li>
            ))}
          </ul>
        </div>
        <DialogFooter className="sm:justify-between">
          <p className="self-center text-xs text-foreground-light">
            {messages.length >= REPLAY_MAX_LIMIT
              ? `Showing the latest ${REPLAY_MAX_LIMIT}`
              : `${messages.length} ${messages.length === 1 ? 'message' : 'messages'}`}
          </p>
          <Button
            type="danger"
            disabled={messages.length === 0 || change.isPending}
            onClick={() => setClearing(true)}
          >
            Delete all in this channel
          </Button>
        </DialogFooter>
      </DialogContent>
      <ConfirmationModal
        visible={clearing}
        variant="destructive"
        title="Delete every stored message in this channel?"
        description={`Clients that join ${topic ?? ''} later get nothing from before now. This cannot be undone.`}
        confirmLabel="Delete all"
        loading={change.isPending}
        onCancel={() => setClearing(false)}
        onConfirm={() => {
          if (!topic) return
          change.mutate(
            { sql: clearTopicSql(topic), done: 'Stored messages deleted' },
            {
              onSettled: () => setClearing(false),
              onSuccess: onClose,
            }
          )
        }}
      />
    </Dialog>
  )
}

export const ReplayMessages = () => {
  const { data, isPending, isError, error } = useReplayTopics(true)
  const [open, setOpen] = useState<string>()
  const [sending, setSending] = useState(false)
  const topics = data ?? []

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1.5">
          <CardTitle>Stored messages</CardTitle>
          <CardDescription>
            By channel, the most recently used first. Open one to read or delete its messages.
          </CardDescription>
        </div>
        <Button type="default" icon={<Send size={14} />} onClick={() => setSending(true)}>
          Send a message
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {isPending && (
          <div className="p-6">
            <GenericSkeletonLoader />
          </div>
        )}
        {isError && (
          <div className="p-6">
            <AlertError error={error} subject="The stored messages could not be read" />
          </div>
        )}
        {!isPending && !isError && topics.length === 0 && (
          <div className="px-6 py-10 text-center">
            <p className="text-sm text-foreground">Nothing stored yet</p>
            <p className="mx-auto mt-1 max-w-md text-sm text-foreground-light">
              Messages show up here when an app sends them with persist, or when the database sends
              them to a private channel.
            </p>
          </div>
        )}
        {topics.length > 0 && (
          <ul className="divide-y divide-border">
            {topics.map((topic) => (
              <li key={topic.topic}>
                <button
                  type="button"
                  onClick={() => setOpen(topic.topic)}
                  className="flex w-full items-center gap-4 px-6 py-3 text-left transition-colors hover:bg-surface-200"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-sm text-foreground">
                    {topic.topic}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-foreground-light">
                    {topic.replayable === topic.stored
                      ? `${topic.stored} stored`
                      : `${topic.replayable} of ${topic.stored} replayable`}
                  </span>
                  <span
                    className="hidden w-28 shrink-0 text-right text-xs text-foreground-light sm:block"
                    title={topic.latest ?? undefined}
                  >
                    {ago(topic.latest)}
                  </span>
                  <ChevronRight size={14} className="shrink-0 text-foreground-lighter" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <TopicDialog topic={open} onClose={() => setOpen(undefined)} />
      {sending && <SendDialog open onClose={() => setSending(false)} />}
    </Card>
  )
}
