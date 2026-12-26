import { Pause } from 'lucide-react'
import { useRouter } from 'next/router'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'

import { useSetProjectStatus } from '@/data/projects/project-detail-query'
import { useProjectPauseMutation } from '@/data/projects/project-pause-mutation'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { PROJECT_STATUS } from '@/lib/constants'

/** Self-hosted: stop the services of a project that has a stack of its own, and keep its data. */
export const PauseStackProjectPanel = () => {
  const router = useRouter()
  const { data: project } = useSelectedProjectQuery()
  const { setProjectStatus } = useSetProjectStatus()
  const [isModalOpen, setIsModalOpen] = useState(false)

  const { mutate: pauseProject, isPending } = useProjectPauseMutation({
    onSuccess: (_, variables) => {
      setProjectStatus({ ref: variables.ref, status: PROJECT_STATUS.INACTIVE })
      setIsModalOpen(false)
      toast.success('The project is paused')
      router.push(`/project/${variables.ref}`)
    },
  })

  if ((project as { stack_kind?: string } | undefined)?.stack_kind !== 'stack') return null
  if (project === undefined || project.status !== PROJECT_STATUS.ACTIVE_HEALTHY) return null

  return (
    <PageSection id="pause-project">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Pause project</PageSectionTitle>
          <PageSectionDescription>
            Stop this project&apos;s services to free their memory, and keep its data
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>

      <PageSectionContent>
        <div className="flex flex-col gap-3 rounded-md border border-default bg-surface-100 p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-foreground-light">
            While it is paused, apps that use this project get an error. You can resume it at any
            time from the project&apos;s page.
          </p>
          <Button
            type="default"
            className="shrink-0"
            icon={<Pause />}
            onClick={() => setIsModalOpen(true)}
          >
            Pause project
          </Button>
        </div>
      </PageSectionContent>

      <ConfirmationModal
        variant="warning"
        visible={isModalOpen}
        loading={isPending}
        title="Pause this project?"
        confirmLabel="Pause project"
        confirmLabelLoading="Pausing project"
        onCancel={() => setIsModalOpen(false)}
        onConfirm={() => pauseProject({ ref: project.ref })}
      >
        <p className="text-sm text-foreground-light">
          Its database, Auth, API and storage stop until you resume it. No data is removed.
        </p>
      </ConfirmationModal>
    </PageSection>
  )
}
