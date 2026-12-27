import { Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  cn,
  Input_Shadcn_,
  Label_Shadcn_,
  Switch,
  TextArea_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { CRON_PRESETS, describeCron, statusVariant } from './ServerFunctions.utils'
import {
  useFunctionSchedulesQuery,
  useScheduleMutation,
  type FunctionDetail,
} from '@/data/functions/functions-query'

const formatDate = (value: string | null | undefined) =>
  value
    ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : ''

/** Calls the function on a schedule, from Socket itself, with the service key */
export const FunctionSchedules = ({
  projectRef,
  fn,
}: {
  projectRef?: string
  fn: FunctionDetail
}) => {
  const { data: schedules, error, isPending } = useFunctionSchedulesQuery(projectRef, fn.slug)
  const { mutate, isPending: isSaving } = useScheduleMutation(projectRef, fn.slug)
  const [cron, setCron] = useState('*/5 * * * *')
  const [body, setBody] = useState('')

  const described = describeCron(cron)
  const onError = (cause: Error) => toast.error(cause.message)

  const onAdd = () => {
    if (!described) return toast.error('Write five fields: minute, hour, day, month, weekday')
    let parsed: unknown
    if (body.trim()) {
      try {
        parsed = JSON.parse(body)
      } catch {
        return toast.error('The body is not valid JSON')
      }
    }
    mutate(
      { action: 'create', cron, body: parsed },
      {
        onSuccess: () => {
          toast.success('Schedule added')
          setBody('')
        },
        onError,
      }
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-4">
          <div>
            <p className="text-sm text-foreground">Add a schedule</p>
            <p className="text-sm text-foreground-light">
              Socket sends a POST request to this function at these times, with the service key.
              Times are in UTC and the shortest gap is one minute.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {CRON_PRESETS.map((preset) => (
              <Button
                key={preset.cron}
                type={cron === preset.cron ? 'default' : 'outline'}
                size="tiny"
                onClick={() => setCron(preset.cron)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="schedule-cron">Schedule, as a cron line</Label_Shadcn_>
              <Input_Shadcn_
                id="schedule-cron"
                className="font-mono"
                spellCheck={false}
                value={cron}
                onChange={(event) => setCron(event.target.value)}
              />
              <p
                className={cn('text-xs', described ? 'text-foreground-light' : 'text-destructive')}
              >
                {described
                  ? `${described}, UTC`
                  : 'Five fields: minute, hour, day of month, month, day of week'}
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="schedule-body">JSON body, optional</Label_Shadcn_>
              <TextArea_Shadcn_
                id="schedule-body"
                rows={3}
                spellCheck={false}
                className="font-mono text-xs"
                placeholder='{ "task": "cleanup" }'
                value={body}
                onChange={(event) => setBody(event.target.value)}
              />
            </div>
          </div>
          <div>
            <Button type="primary" icon={<Plus size={14} />} onClick={onAdd} loading={isSaving}>
              Add schedule
            </Button>
          </div>
        </CardContent>
      </Card>

      {!fn.verify_jwt && (schedules?.length ?? 0) > 0 && (
        <Admonition
          type="default"
          title="This function is public"
          description="Anyone who knows its address can start the same work the schedule does. Turn on “Require a token” in its settings if only the schedule should."
        />
      )}

      {error ? (
        <Admonition
          type="warning"
          title="The schedules could not be read"
          description={error.message}
        />
      ) : isPending ? (
        <GenericSkeletonLoader />
      ) : (schedules ?? []).length === 0 ? (
        <p className="text-sm text-foreground-light">This function has no schedules.</p>
      ) : (
        <Card>
          <ul>
            {schedules!.map((schedule) => (
              <li
                key={schedule.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-default px-5 py-4 last:border-b-0"
              >
                <Switch
                  checked={schedule.enabled}
                  aria-label={
                    schedule.enabled ? 'Switch this schedule off' : 'Switch this schedule on'
                  }
                  onCheckedChange={(enabled) =>
                    mutate({ action: 'update', id: schedule.id, enabled }, { onError })
                  }
                />
                <div className="min-w-[200px] flex-1">
                  <p className="text-sm text-foreground">
                    {describeCron(schedule.cron) ?? schedule.cron}
                    <code className="ml-2 text-xs text-foreground-lighter">{schedule.cron}</code>
                  </p>
                  <p className="text-xs text-foreground-light">
                    {schedule.enabled
                      ? `Next run ${formatDate(schedule.next_run_at)}`
                      : 'Switched off'}
                    {schedule.last_run_at && `, last run ${formatDate(schedule.last_run_at)}`}
                  </p>
                  {schedule.last_error && (
                    <p className="mt-1 text-xs text-destructive break-words">
                      {schedule.last_error}
                    </p>
                  )}
                </div>
                {schedule.last_run_at &&
                  (schedule.last_status ? (
                    <Badge variant={statusVariant(schedule.last_status)}>
                      Status {schedule.last_status}
                    </Badge>
                  ) : schedule.last_error ? (
                    <Badge variant="destructive">Not reached</Badge>
                  ) : (
                    <Badge>Running</Badge>
                  ))}
                <Button
                  type="text"
                  className="px-1"
                  icon={<Trash2 size={14} />}
                  aria-label="Delete this schedule"
                  onClick={() =>
                    mutate(
                      { action: 'delete', id: schedule.id },
                      { onSuccess: () => toast.success('Schedule deleted'), onError }
                    )
                  }
                />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}
