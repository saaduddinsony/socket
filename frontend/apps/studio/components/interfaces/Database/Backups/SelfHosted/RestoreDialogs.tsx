import dayjs from 'dayjs'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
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
} from 'ui'

import { useStorageLocationQuery } from '@/data/config/storage-location-query'
import {
  useRestoreBackupMutation,
  useRestoreToNewProjectMutation,
} from '@/data/database/self-hosted-backups-query'
import type { BackupFile } from '@/lib/api/self-hosted/backups'
import { IS_PHP_EDITION } from '@/lib/edition'

const when = (backup: BackupFile) => dayjs(backup.createdAt).format('D MMM YYYY, HH:mm')
const whenMoment = (moment: string) => dayjs(moment).format('D MMM YYYY, HH:mm:ss')

type Props = {
  projectRef: string
  projectName: string
  backup: BackupFile | null
  /** In place of a backup: a moment the project goes back to */
  moment?: string | null
  onClose: () => void
}

/** A backup says itself that it has no files. For a moment, where the files are now decides. */
function useWithoutFiles(projectRef: string, backup: BackupFile | null, moment: string | null) {
  const { data: place } = useStorageLocationQuery(projectRef, { enabled: !!moment })
  return backup ? backup.filesOutside : !!moment && !!place?.available && place.s3 !== null
}

/** Replaces this project's data with a backup, after the person typed the project's name. */
export const RestoreHereDialog = ({
  projectRef,
  projectName,
  backup,
  moment = null,
  undoDays,
  isDefaultProject,
  hasSafetyCopy,
  onClose,
}: Props & { undoDays: number; isDefaultProject: boolean; hasSafetyCopy: boolean }) => {
  const [typed, setTyped] = useState('')
  const { mutate: restore, isPending } = useRestoreBackupMutation(projectRef)
  const withoutFiles = useWithoutFiles(projectRef, backup, moment)
  const close = () => {
    setTyped('')
    onClose()
  }

  return (
    <Dialog open={!!backup || !!moment} onOpenChange={(open) => !open && close()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>
            {moment
              ? `Go back to ${whenMoment(moment)}`
              : `Restore the backup of ${backup ? when(backup) : ''}`}
          </DialogTitle>
          <DialogDescription>
            This puts the project back to how it was then. Everything that changed since is
            replaced.
          </DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="flex flex-col gap-3 text-sm text-foreground-light">
          <ul className="m-0 flex list-disc flex-col gap-2 pl-5">
            <li>
              Tables, users, sign-in settings and storage records go back to the backup. Rows
              written after it are no longer in the project.
            </li>
            <li>
              {withoutFiles
                ? 'Uploaded files are not part of this. They stay in the S3 bucket as they are now, and files that were deleted since do not come back.'
                : 'Uploaded files and analytics tables that were deleted since come back. Files uploaded since stay on the server.'}
            </li>
            <li>
              The data as it is now is kept for {undoDays} days. Until then{' '}
              <span className="text-foreground">Undo restore</span> on this page switches back.
              {hasSafetyCopy &&
                ' The data kept from the restore before this one is removed to make room.'}
            </li>
            <li>
              {IS_PHP_EDITION
                ? 'The project answers during the restore. Anything written while it runs is replaced, so choose a quiet moment. Undo restore brings back the data from just before.'
                : 'The project answers during the restore. At the end its services restart, which takes about a minute.'}
            </li>
            {isDefaultProject && (
              <li>
                The list of projects is part of this database. A project created after this backup
                will be missing from the dashboard afterwards, although it keeps running.
              </li>
            )}
            {backup && !backup.local && (
              <li>The backup is fetched from the off-server storage first.</li>
            )}
            {moment && (
              <li>
                That moment is rebuilt first, beside the running project. For a large database this
                takes a while and needs free disk space of about its size.
              </li>
            )}
          </ul>
          <div className="mt-2 flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="restore-confirm">
              Type <span className="text-foreground font-medium">{projectName}</span> to confirm
            </Label_Shadcn_>
            <Input_Shadcn_
              id="restore-confirm"
              autoComplete="off"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        </DialogSection>
        <DialogFooter>
          <Button type="default" onClick={close}>
            Cancel
          </Button>
          <Button
            type="danger"
            loading={isPending}
            disabled={typed.trim() !== projectName.trim()}
            onClick={() =>
              (backup || moment) &&
              restore(moment ? { moment } : { name: backup!.name }, {
                onSuccess: close,
                onError: (error) => toast.error(`Could not start the restore: ${error.message}`),
              })
            }
          >
            {moment ? 'Go back to this moment' : 'Restore this backup'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Makes a new project and restores a backup into it. The current project is not touched. */
export const RestoreToNewProjectDialog = ({
  projectRef,
  projectName,
  backup,
  moment = null,
  organizationSlug,
  onClose,
}: Props & { organizationSlug?: string }) => {
  const [name, setName] = useState('')
  const { mutate: restore, isPending } = useRestoreToNewProjectMutation(projectRef)
  const withoutFiles = useWithoutFiles(projectRef, backup, moment)
  const close = () => {
    setName('')
    onClose()
  }
  const at = moment ?? backup?.createdAt
  const suggestion = at
    ? `${projectName} (${dayjs(at).format(moment ? 'D MMM HH:mm' : 'D MMM')})`
    : ''

  return (
    <Dialog open={!!backup || !!moment} onOpenChange={(open) => !open && close()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>Restore into a new project</DialogTitle>
          <DialogDescription>
            A new project gets the data{' '}
            {moment
              ? `this project had at ${whenMoment(moment)}`
              : `of the backup of ${backup ? when(backup) : ''}`}
            . This project stays as it is.
          </DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="flex flex-col gap-3 text-sm text-foreground-light">
          <p className="m-0">
            The new project has a database, sign-in service, storage and API keys of its own. Users
            keep their passwords. Apps reach it at its own address with its own keys, and it needs
            about 250 MB of memory.
          </p>
          {withoutFiles && (
            <p className="m-0">
              Uploaded files are not part of this, because they are in an S3 bucket. The new project
              lists them, but cannot open them.
            </p>
          )}
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="restore-project-name">Name of the new project</Label_Shadcn_>
            <Input_Shadcn_
              id="restore-project-name"
              autoComplete="off"
              placeholder={suggestion}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
        </DialogSection>
        <DialogFooter>
          <Button type="default" onClick={close}>
            Cancel
          </Button>
          <Button
            type="primary"
            loading={isPending}
            onClick={() =>
              (backup || moment) &&
              restore(
                {
                  ...(moment ? { moment } : { name: backup!.name }),
                  projectName: name.trim() || suggestion,
                  organizationSlug,
                },
                {
                  onSuccess: close,
                  onError: (error) => toast.error(`Could not start the restore: ${error.message}`),
                }
              )
            }
          >
            Create project and restore
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
