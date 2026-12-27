import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge, Card, CardContent, Switch } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'

import AlertError from '@/components/ui/AlertError'
import {
  isServicesWorking,
  useProjectServicesMutation,
  useProjectServicesQuery,
} from '@/data/projects/project-services-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { ProjectServiceState } from '@/lib/api/self-hosted/metadata'
import { IS_PLATFORM, PROJECT_STATUS } from '@/lib/constants'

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

  return (
    <PageSection id="services">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Services</PageSectionTitle>
          <PageSectionDescription>
            {ownStack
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
                        : `Not available: this server's compose file has no ${service.missing.join(', ')} service`}
                    </p>
                    {service.heldBack === 'low_memory' && !service.enabled && (
                      <p className="text-xs text-warning">
                        Left off when Socket was updated, because this server was short of free
                        memory. Switch it on here when there is room.
                      </p>
                    )}
                  </div>
                  {ownStack && (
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
