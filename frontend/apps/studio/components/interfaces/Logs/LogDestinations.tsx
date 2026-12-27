import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import dayjs from 'dayjs'
import { ArrowLeft, Plus } from 'lucide-react'
import Link from 'next/link'
import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import {
  Button,
  cn,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  TextArea_Shadcn_,
} from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import {
  DESTINATION_KINDS,
  destinationState,
  destinationsUrl,
  fetchLogs,
  sendJson,
  type LogDrain,
  type LogDrainKind,
} from './Logs.utils'
import AlertError from '@/components/ui/AlertError'

const EMPTY_FORM = {
  name: '',
  kind: 'http' as LogDrainKind,
  url: '',
  username: '',
  password: '',
  headers: '',
}

const TONES = {
  ok: 'bg-brand-600',
  waiting: 'bg-foreground-muted',
  paused: 'bg-foreground-muted',
  failing: 'bg-destructive',
} as const

export const LogDestinations = () => {
  const { ref } = useParams()
  const queryClient = useQueryClient()
  const [isFormOpen, setIsFormOpen] = useState(false)
  const [form, setForm] = useState(EMPTY_FORM)
  const [toRemove, setToRemove] = useState<LogDrain | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)

  const queryKey = ['projects', ref, 'log-destinations']
  const list = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      fetchLogs<{ destinations: LogDrain[] }>(destinationsUrl(ref as string), signal),
    enabled: !!ref,
    // What was sent and what failed changes without the page doing anything
    refetchInterval: 15000,
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey })

  const add = useMutation({
    mutationFn: () => sendJson<LogDrain>(destinationsUrl(ref as string), 'POST', form),
    onSuccess: (created) => {
      toast.success(`"${created.name}" was added. It gets the lines written from now on.`)
      setForm(EMPTY_FORM)
      setIsFormOpen(false)
      refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const setEnabled = useMutation({
    mutationFn: (destination: LogDrain) =>
      sendJson<LogDrain>(destinationsUrl(ref as string, `/${destination.id}`), 'PATCH', {
        enabled: !destination.enabled,
      }),
    onSuccess: (changed) => {
      toast.success(changed.enabled ? `"${changed.name}" continues` : `"${changed.name}" is paused`)
      refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const remove = useMutation({
    mutationFn: (destination: LogDrain) =>
      sendJson(destinationsUrl(ref as string, `/${destination.id}`), 'DELETE'),
    onSuccess: (_, destination) => {
      toast.success(`"${destination.name}" was removed`)
      setToRemove(null)
      refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const sendTest = async (destination: LogDrain) => {
    setTestingId(destination.id)
    try {
      const answer = await sendJson<{ delivered: boolean; error: string | null }>(
        destinationsUrl(ref as string, `/${destination.id}/test`),
        'POST'
      )
      if (answer.delivered) toast.success(`"${destination.name}" took the test line`)
      else toast.error(answer.error ?? 'The test line did not get through')
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setTestingId(null)
    }
  }

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    add.mutate()
  }

  const destinations = list.data?.destinations ?? []
  const kind = DESTINATION_KINDS[form.kind]
  const field = (name: keyof typeof EMPTY_FORM) => ({
    id: `destination-${name}`,
    value: form[name],
    onChange: (event: { target: { value: string } }) =>
      setForm((current) => ({ ...current, [name]: event.target.value })),
  })

  return (
    <div className="flex flex-col gap-5 px-5 py-6 mx-auto w-full max-w-4xl">
      <div>
        <Link
          href={`/project/${ref}/logs`}
          className="inline-flex items-center gap-1 text-xs text-foreground-light hover:text-foreground"
        >
          <ArrowLeft size={12} /> Logs
        </Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl">Send logs to other tools</h1>
            <p className="text-sm text-foreground-light mt-1 max-w-2xl">
              New lines of this project are sent on every few seconds, with keys, tokens and
              passwords already removed. A tool that was not reachable gets the lines it missed, up
              to one day back.
            </p>
          </div>
          {!isFormOpen && (
            <Button type="primary" icon={<Plus />} onClick={() => setIsFormOpen(true)}>
              Add a destination
            </Button>
          )}
        </div>
      </div>

      {isFormOpen && (
        <form
          onSubmit={onSubmit}
          className="flex flex-col gap-4 rounded-3xl border border-default bg-surface-100 p-5"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label_Shadcn_ htmlFor="destination-name">Name</Label_Shadcn_>
              <Input_Shadcn_ {...field('name')} placeholder="Grafana" maxLength={80} required />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label_Shadcn_ htmlFor="destination-kind">Format</Label_Shadcn_>
              <Select_Shadcn_
                value={form.kind}
                onValueChange={(value) =>
                  setForm((current) => ({ ...current, kind: value as LogDrainKind }))
                }
              >
                <SelectTrigger_Shadcn_ id="destination-kind">
                  <SelectValue_Shadcn_ />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  {(Object.keys(DESTINATION_KINDS) as LogDrainKind[]).map((key) => (
                    <SelectItem_Shadcn_ key={key} value={key}>
                      {DESTINATION_KINDS[key].label}
                    </SelectItem_Shadcn_>
                  ))}
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label_Shadcn_ htmlFor="destination-url">Address</Label_Shadcn_>
            <Input_Shadcn_
              {...field('url')}
              type="url"
              placeholder={kind.placeholder}
              className="font-mono"
              required
            />
            <p className="text-xs text-foreground-lighter">{kind.hint}</p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label_Shadcn_ htmlFor="destination-username">User name (optional)</Label_Shadcn_>
              <Input_Shadcn_ {...field('username')} autoComplete="off" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label_Shadcn_ htmlFor="destination-password">Password (optional)</Label_Shadcn_>
              <Input_Shadcn_ {...field('password')} type="password" autoComplete="new-password" />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label_Shadcn_ htmlFor="destination-headers">Headers (optional)</Label_Shadcn_>
            <TextArea_Shadcn_
              {...field('headers')}
              rows={3}
              placeholder={'Authorization: Bearer your-key\nX-Scope-OrgID: 1'}
              className="font-mono text-xs"
              spellCheck={false}
            />
            <p className="text-xs text-foreground-lighter">
              One per line, for tools that want a key in a header. The values are kept on this
              server and are not shown again.
            </p>
          </div>

          <div className="flex justify-end gap-2">
            <Button
              type="default"
              htmlType="button"
              onClick={() => {
                setIsFormOpen(false)
                setForm(EMPTY_FORM)
              }}
            >
              Cancel
            </Button>
            <Button type="primary" htmlType="submit" loading={add.isPending}>
              Add destination
            </Button>
          </div>
        </form>
      )}

      {list.isError ? (
        <AlertError error={list.error} subject="Failed to retrieve the destinations" />
      ) : list.isPending ? (
        <GenericSkeletonLoader />
      ) : destinations.length === 0 ? (
        !isFormOpen && (
          <div className="flex flex-col items-center gap-2 rounded-3xl border border-default bg-surface-100 px-6 py-14 text-center">
            <p className="text-sm font-medium text-foreground">Logs stay on this server</p>
            <p className="max-w-md text-sm text-foreground-light">
              Add a destination to also have them in Grafana Loki, Datadog or any tool that takes
              JSON over HTTP.
            </p>
          </div>
        )
      ) : (
        <ul className="flex flex-col gap-3">
          {destinations.map((destination) => {
            const state = destinationState(destination)
            return (
              <li
                key={destination.id}
                className="flex flex-col gap-3 rounded-3xl border border-default bg-surface-100 p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{destination.name}</p>
                    <p className="mt-0.5 break-all font-mono text-xs text-foreground-light">
                      {destination.url}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="default"
                      size="tiny"
                      loading={testingId === destination.id}
                      onClick={() => sendTest(destination)}
                    >
                      Send a test line
                    </Button>
                    <Button
                      type="default"
                      size="tiny"
                      disabled={setEnabled.isPending}
                      onClick={() => setEnabled.mutate(destination)}
                    >
                      {destination.enabled ? 'Pause' : 'Continue'}
                    </Button>
                    <Button type="danger" size="tiny" onClick={() => setToRemove(destination)}>
                      Remove
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-foreground-light">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={cn('h-1.5 w-1.5 rounded-full', TONES[state.tone])} />
                    {state.label}
                  </span>
                  <span>{DESTINATION_KINDS[destination.kind]?.label ?? destination.kind}</span>
                  <span>{destination.linesSent.toLocaleString()} lines sent</span>
                  {destination.lastSentAt && (
                    <span>last {dayjs(destination.lastSentAt).format('D MMM, HH:mm:ss')}</span>
                  )}
                  {destination.headerNames.length > 0 && (
                    <span>headers: {destination.headerNames.join(', ')}</span>
                  )}
                </div>

                {destination.enabled && destination.lastError && (
                  <p className="break-words rounded-2xl border border-destructive-400 bg-destructive-200 px-3 py-2 text-xs text-foreground">
                    {destination.lastError} Socket keeps trying.
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <ConfirmationModal
        visible={toRemove !== null}
        variant="destructive"
        title="Remove this destination"
        confirmLabel="Remove"
        loading={remove.isPending}
        onCancel={() => setToRemove(null)}
        onConfirm={() => toRemove && remove.mutate(toRemove)}
      >
        <p className="text-sm text-foreground-light">
          Socket stops sending logs to "{toRemove?.name}". What it already received stays there.
        </p>
      </ConfirmationModal>
    </div>
  )
}
