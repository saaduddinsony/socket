import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent, Switch } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'

import { CodeRunnerCard } from './CodeRunnerCard'
import AlertError from '@/components/ui/AlertError'
import {
  isServicesWorking,
  useProjectServicesMutation,
  useProjectServicesQuery,
  useProjectStackUpdateMutation,
} from '@/data/projects/project-services-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { ProjectServices, ProjectServiceState } from '@/lib/api/self-hosted/metadata'
import { IS_PLATFORM, PROJECT_STATUS } from '@/lib/constants'

const PART_NAMES: Record<string, string> = {
  db: 'Database',
  auth: 'Auth',
  rest: 'Data API',
  storage: 'Storage',
}

/** "Auth and Storage", "Database, Auth and Storage" */
export function partsText(roles: string[]): string {
  const names = roles.map((role) => PART_NAMES[role] ?? role)
  if (names.length < 2) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** What to say about the versions this project runs. Nothing when they are the server's. */
export function updateNotice(
  data: Pick<ProjectServices, 'outdated' | 'updateJob'>
): { tone: 'working' | 'failed' | 'outdated'; text: string } | null {
  if (data.updateJob?.state === 'running') {
    return { tone: 'working', text: `Updating this project: ${data.updateJob.step}` }
  }
  if (!data.outdated?.length) return null
  const many = data.outdated.length > 1
  const which = `${partsText(data.outdated)} of this project ${many ? 'run' : 'runs'} an older version than this server.`
  if (data.updateJob?.state === 'failed') {
    return {
      tone: 'failed',
      text: `${which} The last update did not go through: ${data.updateJob.error ?? 'unknown reason'}`,
    }
  }
  return {
    tone: 'outdated',
    text: `${which} Updating backs up its database first, then restarts what is updated for a few seconds. No data is changed.`,
  }
}

/** A switch that asks first when the service takes this much memory or more. */
const ASK_FIRST_MB = 200

export function memoryText(memoryMb: number): string {
  if (memoryMb <= 0) return 'No extra memory'
  if (memoryMb >= 1000) {
    const gb = memoryMb / 1000
    return `About ${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB of memory`
  }
  return `About ${memoryMb} MB of memory`
}

export function stateText(service: ProjectServiceState, working: boolean): string {
  if (!service.available) return 'Not on this server'
  if (!service.enabled) return working && service.state !== 'off' ? 'Stopping' : 'Off'
  if (service.state === 'running') return 'Running'
  if (service.state === 'stopped') return 'Stopped'
  if (working || service.state === 'starting') return 'Starting'
  return 'Not answering'
}

/**
 * Self-hosted: the services a project can have beside its database, Auth, Data API and
 * storage. Each costs memory, so each has a switch. Nothing a service stored is removed
 * when it is switched off.
 */
export const ProjectServicesPanel = () => {
  const { data: project } = useSelectedProjectQuery()
  const ref = project?.ref
  const ownStack = (project as { stack_kind?: string } | undefined)?.stack_kind === 'stack'
  const active = project?.status === PROJECT_STATUS.ACTIVE_HEALTHY

  const { data, error, isError, isPending } = useProjectServicesQuery(ref, {
    enabled: !IS_PLATFORM && active,
  })
  const { mutate, isPending: isSaving, variables } = useProjectServicesMutation(ref)
  const { mutate: update, isPending: isUpdating } = useProjectStackUpdateMutation(ref)
  const [asking, setAsking] = useState<ProjectServiceState | null>(null)

  if (IS_PLATFORM || project === undefined || !active) return null

  const working = isServicesWorking(data) || isSaving
  const change = (service: ProjectServiceState, enabled: boolean) =>
    mutate(
      { [service.name]: enabled },
      {
        onSuccess: () =>
          toast.success(
            enabled ? `${service.label} is starting` : `${service.label} is switched off`
          ),
        onError: (failure) => toast.error(failure.message),
      }
    )

  const notice = data && ownStack ? updateNotice(data) : null

  return (
    <PageSection id="services">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Services</PageSectionTitle>
          <PageSectionDescription>
            {data?.onJoinedServer
              ? 'This project runs on another server, where it has its database, Auth, Data API and storage. The services below are available only for projects on the main server.'
              : ownStack
              ? 'What this project runs beside its database, Auth, Data API and storage. Switch on what it uses, so that the server keeps memory free for the rest.'
              : 'The services of this project are part of the server itself and run as long as Socket does.'}
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>

      <PageSectionContent>
        {isError && <AlertError error={error} subject="The services could not be read" />}
        {isPending && !isError && (
          <div className="flex items-center gap-2 text-sm text-foreground-light">
            <Loader2 className="animate-spin" size={14} strokeWidth={1.5} /> Reading the services
          </div>
        )}
        {data && data.services.length === 0 && (
          <p className="text-sm text-foreground-light">
            This server is on a release from before services could be switched for each project.
            Update Socket to get them.
          </p>
        )}
        {notice && (
          <div className="mb-4 flex flex-col gap-3 rounded-3xl border border-default bg-surface-100 p-5 sm:flex-row sm:items-center sm:justify-between">
            <p
              className={
                notice.tone === 'failed' ? 'text-sm text-warning' : 'text-sm text-foreground-light'
              }
            >
              {notice.text}
            </p>
            {notice.tone === 'working' ? (
              <Loader2 className="shrink-0 animate-spin" size={16} strokeWidth={1.5} />
            ) : (
              <Button
                type="default"
                className="shrink-0"
                loading={isUpdating}
                disabled={working}
                onClick={() =>
                  update(undefined, {
                    onSuccess: () => toast.success('Updating the services of this project'),
                    onError: (failure) => toast.error(failure.message),
                  })
                }
              >
                {notice.tone === 'failed' ? 'Try again' : 'Update services'}
              </Button>
            )}
          </div>
        )}
        {data && data.services.length > 0 && (
          <Card>
            {data.services.map((service) => {
              const changing = isSaving && variables?.[service.name] !== undefined
              const state = stateText(service, working)
              return (
                <CardContent
                  key={service.name}
                  className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm text-foreground">{service.label}</p>
                      <Badge variant={state === 'Not answering' ? 'warning' : 'default'}>
                        {state}
                      </Badge>
                    </div>
                    <p className="text-sm text-foreground-light">{service.description}</p>
                    <p className="text-xs text-foreground-lighter">
                      {service.available
                        ? `${memoryText(service.memoryMb)} for this project while it is on`
                        : data.onJoinedServer
                          ? 'Not available for a project on another server'
                          : `Not available: this server's compose file has no ${service.missing.join(', ')} service`}
                    </p>
                    {service.heldBack === 'low_memory' && !service.enabled && (
                      <p className="text-xs text-warning">
                        Left off when Socket was updated, because this server was short of free
                        memory. Switch it on here when there is room.
                      </p>
                    )}
                  </div>
                  {ownStack && !data.onJoinedServer && (
                    <div className="flex shrink-0 items-center gap-2">
                      {(changing || (working && service.enabled && state === 'Starting')) && (
                        <Loader2 className="animate-spin" size={16} strokeWidth={1.5} />
                      )}
                      <Switch
                        size="large"
                        aria-label={`${service.label} for this project`}
                        checked={service.enabled}
                        disabled={working || (!service.available && !service.enabled)}
                        onCheckedChange={(enabled) =>
                          enabled && service.memoryMb >= ASK_FIRST_MB
                            ? setAsking(service)
                            : change(service, enabled)
                        }
                      />
                    </div>
                  )}
                </CardContent>
              )
            })}
          </Card>
        )}
        {data && data.services.length > 0 && !data.onJoinedServer && (
          <CodeRunnerCard projectRef={ref} />
        )}
        {data?.job?.state === 'running' && (
          <p className="mt-3 text-sm text-foreground-light">{data.job.step}…</p>
        )}
        {data?.job?.state === 'failed' && (
          <p className="mt-3 text-sm text-warning">
            The last change did not finish: {data.job.error}. Switch the service off and on again
            to retry.
          </p>
        )}
      </PageSectionContent>

      <ConfirmationModal
        visible={asking !== null}
        title={`Switch on ${asking?.label ?? 'this service'}?`}
        confirmLabel="Switch on"
        onCancel={() => setAsking(null)}
        onConfirm={() => {
          if (asking) change(asking, true)
          setAsking(null)
        }}
      >
        <p className="text-sm text-foreground-light">
          {asking ? memoryText(asking.memoryMb) : ''} will be taken on this server for as long as
          it is on, for this project alone. Starting takes a minute or two. You can switch it off
          again at any time, and what it stored stays.
        </p>
      </ConfirmationModal>
    </PageSection>
  )
}
