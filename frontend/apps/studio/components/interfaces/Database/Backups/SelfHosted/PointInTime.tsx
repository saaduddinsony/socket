import dayjs from 'dayjs'
import { History } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent, Input_Shadcn_, Label_Shadcn_ } from 'ui'
import { Admonition } from 'ui-patterns'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import { formatSize, momentFromInput, toInputValue } from './Backups.utils'
import {
  useDisablePitrMutation,
  useEnablePitrMutation,
} from '@/data/database/self-hosted-backups-query'
import type { PitrStatus } from '@/lib/api/self-hosted/backups'

const when = (time: string) => dayjs(time).format('D MMM YYYY, HH:mm:ss')

/**
 * Going back to any minute: turning it on and off, how far back it reaches, and choosing a
 * moment. What happens with the chosen moment is up to the page, which owns the dialogs.
 */
export const PointInTime = ({
  projectRef,
  pitr,
  isBusy,
  onRestoreHere,
  onRestoreNew,
}: {
  projectRef: string
  pitr: PitrStatus
  /** A backup, restore or other job of this project runs */
  isBusy: boolean
  onRestoreHere: (moment: string) => void
  onRestoreNew: (moment: string) => void
}) => {
  const [confirmOn, setConfirmOn] = useState(false)
  const [confirmOff, setConfirmOff] = useState(false)
  // Empty until the person picks one: "five minutes ago" is worked out when they press
  const [typed, setTyped] = useState('')
  const { mutate: enable, isPending: isEnabling } = useEnablePitrMutation(projectRef)
  const { mutate: disable, isPending: isDisabling } = useDisablePitrMutation(projectRef)

  const chosen = momentFromInput(typed)
  const tooEarly = !!chosen && !!pitr.from && chosen < pitr.from
  const inFuture = !!chosen && new Date(chosen).getTime() > Date.now()
  const usable = !!chosen && !tooEarly && !inFuture && !!pitr.from && !isBusy
  const maxGb = (pitr.maxBytes / 1024 ** 3).toFixed(pitr.maxBytes < 1024 ** 3 ? 1 : 0)

  return (
    <div className="flex flex-col gap-3">
      <div>
        <h2 className="text-base text-foreground m-0">Go back to any minute</h2>
        <p className="text-sm text-foreground-light mt-1 m-0 max-w-2xl">
          Between two backups a mistake can still cost hours. With this on, Socket saves every
          change the database makes, so the project can go back to the second before the mistake.
        </p>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-4">
          {!pitr.enabled ? (
            <div className="flex flex-wrap items-center justify-between gap-4">
              <p className="text-sm text-foreground-light m-0 max-w-xl">
                Not on. Saved changes are kept for {pitr.days} days and may use up to {maxGb} GB of
                this server&apos;s disk. They never use more: when the space is full, saving pauses
                and this page says so.
              </p>
              <Button type="primary" disabled={isBusy} onClick={() => setConfirmOn(true)}>
                Turn on
              </Button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-foreground">
                      {pitr.from
                        ? `From ${when(pitr.from)} until now`
                        : 'No minute to go back to yet'}
                    </span>
                    <Badge variant={pitr.from ? 'success' : 'warning'}>
                      {pitr.from ? 'On' : 'Paused'}
                    </Badge>
                  </div>
                  <p className="text-foreground-light m-0 mt-1">
                    Saved changes use {formatSize(pitr.archiveBytes)} of {maxGb} GB and are kept for{' '}
                    {pitr.days} days.
                  </p>
                </div>
                <Button type="default" disabled={isBusy} onClick={() => setConfirmOff(true)}>
                  Turn off
                </Button>
              </div>

              {pitr.error && (
                <Admonition
                  type="warning"
                  title="Saved changes need attention"
                  description={pitr.error}
                />
              )}

              {pitr.from && (
                <div className="flex flex-col gap-2 border-t pt-4">
                  <Label_Shadcn_ htmlFor="pitr-moment">
                    Moment to go back to (your time)
                  </Label_Shadcn_>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input_Shadcn_
                      id="pitr-moment"
                      type="datetime-local"
                      step={1}
                      className="w-auto"
                      min={toInputValue(pitr.from)}
                      value={typed}
                      onChange={(event) => setTyped(event.target.value)}
                    />
                    <Button
                      type="default"
                      icon={<History />}
                      disabled={!usable}
                      onClick={() => chosen && onRestoreHere(chosen)}
                    >
                      Go back to this moment
                    </Button>
                    <Button
                      type="default"
                      disabled={!usable}
                      onClick={() => chosen && onRestoreNew(chosen)}
                    >
                      Open it in a new project
                    </Button>
                  </div>
                  {(tooEarly || inFuture) && (
                    <p className="text-xs text-warning m-0">
                      {tooEarly
                        ? `The earliest moment is ${when(pitr.from)}.`
                        : 'This moment has not come yet.'}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <ConfirmationModal
        visible={confirmOn}
        title="Save every change of this project?"
        confirmLabel="Turn on"
        loading={isEnabling}
        onCancel={() => setConfirmOn(false)}
        onConfirm={() =>
          enable(undefined, {
            onSuccess: () => setConfirmOn(false),
            onError: (error) => toast.error(`Could not turn this on: ${error.message}`),
          })
        }
      >
        <p className="text-sm text-foreground-light">
          The database restarts once, so the project&apos;s API is away for some seconds. Then a
          first full copy is made, and from its end on the project can go back to any moment. No
          data is changed.
        </p>
      </ConfirmationModal>
      <ConfirmationModal
        visible={confirmOff}
        variant="destructive"
        title="Stop saving changes?"
        confirmLabel="Turn off and remove"
        loading={isDisabling}
        onCancel={() => setConfirmOff(false)}
        onConfirm={() =>
          disable(undefined, {
            onSuccess: () => {
              setConfirmOff(false)
              toast.success('Changes are no longer saved. Backups are untouched.')
            },
            onError: (error) => toast.error(`Could not turn this off: ${error.message}`),
          })
        }
      >
        <p className="text-sm text-foreground-light">
          The saved changes are removed and their space is freed. The project can then only go back
          to a backup. Backups are not touched, and the database does not restart.
        </p>
      </ConfirmationModal>
    </div>
  )
}
