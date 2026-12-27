import { useParams } from 'common'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Checkbox_Shadcn_,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Input_Shadcn_,
} from 'ui'

import { useBranchCreateMutation } from '@/data/branches/branch-create-mutation'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { IS_PHP_EDITION } from '@/lib/edition'
import { useAppStateSnapshot } from '@/state/app-state'

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/

/** Makes a branch with a database, sign-ins and files of its own on a self-hosted server. */
export const SocketCreateBranchDialog = () => {
  const { ref } = useParams()
  const snap = useAppStateSnapshot()
  const { data: project } = useSelectedProjectQuery()
  // Opened from inside a branch, the new branch still belongs to the project
  const projectRef = project?.parent_project_ref || ref

  const [name, setName] = useState('')
  const [withData, setWithData] = useState(false)

  const close = () => {
    snap.setShowCreateBranchModal(false)
    setName('')
    setWithData(false)
  }

  const { mutate: createBranch, isPending } = useBranchCreateMutation({
    onSuccess: () => {
      toast.success(`Branch "${name.trim()}" is being made. It is ready in about a minute.`)
      close()
    },
    onError: (error) => toast.error(error.message),
  })

  const trimmed = name.trim()
  const problem =
    trimmed === ''
      ? null
      : trimmed.toLowerCase() === 'main'
        ? '"main" is the name of production.'
        : !NAME.test(trimmed)
          ? 'Use up to 40 letters, digits, "-" and "_", starting with a letter or digit.'
          : null

  return (
    <Dialog open={snap.showCreateBranchModal} onOpenChange={(open) => !open && close()}>
      <DialogContent size="medium" aria-describedby={undefined}>
        <DialogHeader padding="small">
          <DialogTitle>New branch</DialogTitle>
        </DialogHeader>
        <DialogSectionSeparator />
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (!projectRef || !trimmed || problem) return
            createBranch({ projectRef, branchName: trimmed, withData })
          }}
        >
          <DialogSection padding="medium" className="flex flex-col gap-5">
            <div className="flex flex-col gap-2">
              <label htmlFor="socket-branch-name" className="text-sm text-foreground">
                Name
              </label>
              <Input_Shadcn_
                id="socket-branch-name"
                autoFocus
                autoComplete="off"
                placeholder="new-checkout"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              {problem && <p className="text-sm text-destructive">{problem}</p>}
            </div>

            <p className="text-sm text-foreground-light">
              The branch gets a database, sign-ins, API keys and file storage of its own, with the
              same tables, functions, policies, buckets and sign-in settings as production. Nothing
              you do on it reaches production until you merge.
            </p>

            <label className="flex items-start gap-3 text-sm">
              <Checkbox_Shadcn_
                className="mt-0.5"
                checked={withData}
                onCheckedChange={(checked) => setWithData(checked === true)}
              />
              <span>
                <span className="text-foreground">Copy production&apos;s data into the branch</span>
                <span className="block text-foreground-light">
                  {withData
                    ? 'Every row, every user with their password hash, and every file is copied. Anyone who can open the branch can read them.'
                    : 'Off: the branch starts with no rows, no users and no files.'}
                </span>
              </span>
            </label>

            <p className="text-xs text-foreground-lighter">
              {IS_PHP_EDITION
                ? 'Scheduled jobs and secrets stay behind, so that nothing runs or is sent twice.'
                : 'A running branch uses about 250 MB of memory and counts toward the number of projects this server may hold.'}
            </p>
          </DialogSection>
          <DialogFooter padding="small">
            <Button type="default" disabled={isPending} onClick={close}>
              Cancel
            </Button>
            <Button
              htmlType="submit"
              type="primary"
              loading={isPending}
              disabled={!trimmed || !!problem}
            >
              Create branch
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
