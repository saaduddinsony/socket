import { useQueryClient } from '@tanstack/react-query'
import { Play } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from 'ui'

import { projectKeys } from '@/data/projects/keys'
import { useSetProjectStatus } from '@/data/projects/project-detail-query'
import { useProjectRestoreMutation } from '@/data/projects/project-restore-mutation'
import { PROJECT_STATUS } from '@/lib/constants'

/**
 * Self-hosted: a project with a stack of its own that was paused. Its services are stopped
 * and its data is kept, so the only thing to do here is to start it again.
 */
export const StackPausedState = ({ projectRef, name }: { projectRef: string; name?: string }) => {
  const queryClient = useQueryClient()
  const { setProjectStatus } = useSetProjectStatus()

  const { mutate: resume, isPending } = useProjectRestoreMutation({
    onSuccess: async () => {
      setProjectStatus({ ref: projectRef, status: PROJECT_STATUS.ACTIVE_HEALTHY })
      await queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectRef) })
      toast.success('The project is running again')
    },
  })

  return (
    <div className="flex h-full w-full items-center justify-center p-6">
      <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-default bg-surface-100 p-8 text-center">
        <p className="text-sm font-medium text-foreground">
          {name ? `"${name}"` : 'This project'} is paused
        </p>
        <p className="text-sm text-foreground-light">
          Its services are stopped and use no memory. Its data is kept. Apps cannot reach it until
          it is resumed, which usually takes under a minute.
        </p>
        <Button
          type="primary"
          icon={<Play />}
          loading={isPending}
          disabled={isPending}
          onClick={() => resume({ ref: projectRef })}
        >
          {isPending ? 'Starting the project' : 'Resume project'}
        </Button>
      </div>
    </div>
  )
}
